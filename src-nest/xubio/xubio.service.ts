import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto'
import { PrismaService } from '../prisma.service'
import { classifyProduct, foldText, isNotAProduct } from '../products/product-types'
import { XubioClient, type XubioItem, type XubioPriceInfo, type XubioProgress } from './xubio-client'

// Leer todo Xubio tarda unos 11 minutos: una vez por hora alcanza y no lo sobrecarga.
const AUTO_SYNC_MS = 60 * 60_000
// Cada cuánto se fija si ya toca actualizar.
const CHECK_MS = 5 * 60_000
// Tope de filas que se mandan al panel por lista (sobra para este catálogo).
const LIST_LIMIT = 5000
// Lo leído en la vista previa se reusa al tocar "Actualizar ahora" si pasaron menos de 10 minutos.
const CACHE_MS = 10 * 60_000

type Job = {
  id: string
  kind: 'preview' | 'sync'
  state: 'running' | 'done' | 'error'
  progress: { done: number; total: number | null }
  startedAt: string
  finishedAt?: string
  result?: unknown
  error?: string
}

type Change = { productId: string; product: string; variant: string; code: string; before: number; after: number }
type Plan = {
  summary: {
    xubioProducts: number
    matched: number
    changes: number
    unchanged: number
    notInXubio: number
    xubioNotOnWeb: number
    blockedNoPrice: number
    unreadable: number
    /** Unidades vendidas en la tienda que Xubio todavía no descontó (se restan del stock de Xubio). */
    pendingWebSales: number
    /** Productos cuyo precio minorista o nombre es distinto en Xubio. */
    priceChanges: number
    nameChanges: number
    /** Lista de precios usada ("02- Lista Nezha") o por qué no se pudo leer. */
    priceList: string | null
    priceListError: string | null
    /** Si esta vez se aplicaron (los interruptores están prendidos). */
    pricesApplied: boolean
    namesApplied: boolean
  }
  changes: Change[]
  xubioNotOnWebSample: string[]
  blockedSample: string[]
  /** Listas completas para ver en el panel. */
  lists: {
    notInXubio: Array<{ product: string; variant: string; sku: string }>
    xubioNotOnWeb: Array<{ code: string; name: string; stock: number; variants: number }>
    blocked: Array<{ product: string; sku: string; xubioStock: number }>
    prices: Array<{ product: string; sku: string; before: number; after: number }>
    names: Array<{ sku: string; before: string; after: string }>
  }
  /** Por producto: lo que hay que escribir (stock, talles, y precio/nombre si están prendidos). */
  updates: Map<string, { updatedAt: Date; variants: any[] | null; stock: number; priceRetail?: number; name?: string }>
  /** Lo que hay que recordar para la próxima vuelta (se guarda solo al actualizar). */
  memory: XubioMemory
  /** Los productos de la página tal como se leyeron (para no volver a leerlos). */
  onWeb: Array<{ name: string; sku: string; variants: unknown }>
}

/**
 * Lo que la página recuerda entre actualizaciones para no "devolver" lo vendido en la tienda:
 * - since: desde cuándo se cuentan las ventas de la tienda (las de antes ya se resolvieron a mano).
 * - stock: el stock que tenía Xubio en la última actualización, por código.
 * - absorbed: por línea de pedido, cuántas unidades Xubio ya descontó (porque las facturaron).
 */
type XubioMemory = { since: string; stock: Record<string, number>; absorbed: Record<string, number> }

// Si Xubio no descuenta una venta de la tienda en 7 días, se deja de restar (se supone que se resolvió de otra forma).
const PENDING_DAYS = 7
// Estados en los que el pedido no descontó stock (o ya lo devolvió).
const NO_STOCK_STATUSES = ['cancelado', 'rechazado', 'reservado'] as const

/**
 * Trae el stock de Xubio y lo copia a la página. Xubio manda: la página solo lee de Xubio y nunca le escribe.
 * Se compara por código: el "Código" de Xubio (UsrCode del Excel) contra el SKU y los códigos de cada talle/color.
 */
@Injectable()
export class XubioService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(XubioService.name)
  private timer?: ReturnType<typeof setInterval>
  private running = false
  private lastAutoAttempt = 0
  private job: Job | null = null
  /** Productos de Xubio que no están en la web, de la última lectura (para poder agregarlos). */
  private notOnWeb = new Map<string, NotOnWebGroup>()
  private cache?: { at: number; key: string; data: { items: XubioItem[]; unmatchedStock: number; priceInfo?: XubioPriceInfo } }
  private client?: { key: string; instance: XubioClient }

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    // Render (plan gratis) apaga el servidor cuando no hay visitas, y dormido no corre ningún reloj.
    // Por eso no se espera "1 hora desde que arrancó": cada pocos minutos (y al despertar) se fija
    // cuándo fue la última actualización, y si pasó 1 hora, actualiza.
    this.timer = setInterval(() => { void this.autoSync() }, CHECK_MS)
    this.timer.unref()
    setTimeout(() => { void this.autoSync() }, 30_000).unref()
  }

  onModuleDestroy() { if (this.timer) clearInterval(this.timer) }

  async status() {
    const connection = await this.prisma.xubioConnection.findUnique({ where: { id: 'main' } })
    if (!connection) return { connected: false }
    return {
      connected: true,
      clientHint: connection.clientHint,
      autoSync: connection.autoSync,
      syncPrices: connection.syncPrices,
      syncNames: connection.syncNames,
      lastSyncAt: connection.lastSyncAt,
      lastResult: connection.lastResult,
      lastError: connection.lastError,
      connectedAt: connection.createdAt,
    }
  }

  async connect(body: any) {
    const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : ''
    const secret = typeof body?.secretId === 'string' ? body.secretId.trim() : ''
    if (!clientId || !secret) throw new BadRequestException('Pegá el Client ID y el Secret ID.')
    if (clientId.length > 300 || secret.length > 300 || /\s/.test(clientId + secret)) throw new BadRequestException('Las claves tienen un formato raro. Copialas de nuevo desde Xubio.')

    // Probamos las claves antes de guardarlas.
    const client = new XubioClient(clientId, secret)
    await client.getToken()

    const data = { clientIdEnc: encrypt(clientId), secretEnc: encrypt(secret), clientHint: `…${clientId.slice(-4)}`, autoSync: false, lastSyncAt: null, lastResult: Prisma.DbNull, lastError: null, memory: Prisma.DbNull }
    await this.prisma.xubioConnection.upsert({ where: { id: 'main' }, create: { id: 'main', ...data }, update: data })
    this.client = undefined
    this.cache = undefined
    await this.log('Conexión con Xubio activada', {})
    return this.status()
  }

  async disconnect() {
    await this.prisma.xubioConnection.deleteMany({ where: { id: 'main' } })
    this.client = undefined
    this.cache = undefined
    await this.log('Conexión con Xubio desactivada', {})
    return { connected: false }
  }

  async setAutoSync(body: any) {
    if (typeof body?.autoSync !== 'boolean') throw new BadRequestException('Falta indicar si se activa o no.')
    const connection = await this.prisma.xubioConnection.findUnique({ where: { id: 'main' } })
    if (!connection) throw new NotFoundException('Primero conectá Xubio.')
    if (body.autoSync && !connection.lastSyncAt) throw new BadRequestException('Antes de activarlo, revisá la vista previa y actualizá el stock una vez a mano.')
    await this.prisma.xubioConnection.update({ where: { id: 'main' }, data: { autoSync: body.autoSync } })
    await this.log(body.autoSync ? 'Stock automático desde Xubio activado' : 'Stock automático desde Xubio pausado', {})
    return this.status()
  }

  /**
   * Xubio puede tardar varios minutos en mandar el stock, así que la lectura corre en segundo plano
   * y el panel pregunta cómo va (getJob). "preview" no escribe nada; "sync" copia el stock a la página.
   */
  start(kind: 'preview' | 'sync') {
    if (this.job?.state === 'running') {
      if (this.job.kind === kind) return this.job
      throw new ConflictException('Ya se está leyendo Xubio. Esperá a que termine.')
    }
    if (this.running) throw new ConflictException('Ya se está actualizando el stock solo. Esperá un minuto.')
    const job: Job = { id: Date.now().toString(36), kind, state: 'running', progress: { done: 0, total: null }, startedAt: new Date().toISOString() }
    this.job = job
    this.running = true
    const onProgress: XubioProgress = (progress) => { job.progress = progress }
    void (async () => {
      try {
        job.result = kind === 'preview' ? await this.preview(onProgress) : await this.runSync('manual', onProgress)
        job.state = 'done'
      } catch (error) {
        job.error = error instanceof Error ? error.message : 'Error desconocido'
        job.state = 'error'
      } finally {
        job.finishedAt = new Date().toISOString()
        this.running = false
      }
    })()
    return job
  }

  /** Prende o apaga copiar desde Xubio el precio minorista ("02- Lista Nezha") y el nombre. */
  async setOptions(body: any) {
    const data: { syncPrices?: boolean; syncNames?: boolean } = {}
    if (typeof body?.syncPrices === 'boolean') data.syncPrices = body.syncPrices
    if (typeof body?.syncNames === 'boolean') data.syncNames = body.syncNames
    if (!Object.keys(data).length) throw new BadRequestException('Falta indicar qué se prende o se apaga.')
    const connection = await this.prisma.xubioConnection.findUnique({ where: { id: 'main' } })
    if (!connection) throw new NotFoundException('Primero conectá Xubio.')
    await this.prisma.xubioConnection.update({ where: { id: 'main' }, data })
    const said = [
      data.syncPrices === undefined ? '' : `precio minorista ${data.syncPrices ? 'activado' : 'pausado'}`,
      data.syncNames === undefined ? '' : `nombres ${data.syncNames ? 'activado' : 'pausado'}`,
    ].filter(Boolean).join(', ')
    await this.log(`Xubio: ${said}`, data)
    return this.status()
  }

  /**
   * Agrega a la página productos que están en Xubio y no en la web. Solo se puede con los de la última lectura:
   * entran con el nombre, el código y el stock de Xubio, sin precio ("Consultar precio") y sin foto.
   */
  async addProducts(body: any, actorId?: string) {
    const codes = Array.isArray(body?.codes) ? [...new Set(body.codes.filter((code: unknown) => typeof code === 'string' && code.trim()).map((code: string) => code.trim()))] as string[] : []
    if (!codes.length || codes.length > 1000) throw new BadRequestException('Elegí qué productos agregar.')
    if (!this.notOnWeb.size) throw new BadRequestException('Tocá "Ver qué cambiaría" de nuevo y después agregalos.')

    const created: Array<{ code: string; name: string; category: string }> = []
    const skipped: Array<{ code: string; name: string; reason: string }> = []
    for (const code of codes) {
      const group = this.notOnWeb.get(code)
      if (!group) { skipped.push({ code, name: '', reason: 'No está en la última lectura de Xubio. Tocá "Ver qué cambiaría" de nuevo.' }); continue }
      const outcome = await this.createFromGroup(group, true)
      if (outcome.ok) created.push({ code, name: group.name, category: outcome.category })
      else skipped.push({ code, name: group.name, reason: outcome.reason })
    }
    if (created.length) {
      await this.prisma.activityLog.create({ data: { userId: actorId ?? null, action: `Agregar ${created.length} productos desde Xubio`, entity: 'product', metadata: { codes: created.map((item) => item.code) } } }).catch(() => null)
    }
    return { created, skipped }
  }

  /**
   * Crea en la página un producto que está en Xubio. No lo crea si ya existe (aunque esté borrado),
   * si hay otro con el mismo nombre o si no parece un producto.
   */
  private async createFromGroup(group: NotOnWebGroup, active: boolean): Promise<{ ok: true; category: string } | { ok: false; reason: string }> {
    const name = group.name
    if (isNotAProduct(name)) return { ok: false, reason: 'No parece un producto (por ejemplo, un descuento).' }
    const sku = group.sku
    const existing = await this.prisma.product.findUnique({ where: { sku }, select: { deletedAt: true } })
    if (existing) {
      this.notOnWeb.delete(group.key)
      return { ok: false, reason: existing.deletedAt ? 'Ya existió en la página y se borró. Restauralo desde Productos.' : 'Ya está en la página.' }
    }
    // Mismo nombre que uno de la página: le faltan talles a ese producto, no hay que crear otro.
    const sameName = await this.prisma.product.findFirst({ where: { deletedAt: null, name: { equals: name, mode: 'insensitive' } }, select: { id: true } })
    if (sameName) return { ok: false, reason: 'Ya hay un producto con ese nombre en la página: sumale el talle/color desde Productos.' }
    const { category } = classifyProduct(name)
    await this.prisma.category.upsert({
      where: { normalizedName: foldText(category) },
      update: {},
      create: { name: category, normalizedName: foldText(category), slug: foldText(category).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') },
    })
    // Un solo código: producto simple. Varios (talles/colores): un producto con sus variantes, como el resto de la tienda.
    const variants = group.items.length > 1
      ? group.items.map((item) => ({ sku: item.code, codes: item.barcode && item.barcode !== item.code ? [item.barcode] : [], color: item.color, size: item.size, gender: '', image: '', stock: item.stock, priceRetail: item.price && item.price > 0 ? item.price : 0, priceWholesale: 0 }))
      : []
    const stock = group.items.reduce((total, item) => total + item.stock, 0)
    // Entra con el precio de la "02- Lista Nezha" si lo tiene (el más bajo de sus talles); si no, "Consultar precio".
    const prices = group.items.map((item) => item.price ?? 0).filter((price) => price > 0)
    const groupPrice = prices.length ? Math.min(...prices) : 0
    const colors = [...new Set(variants.map((variant) => variant.color).filter(Boolean))]
    const sizes = [...new Set(variants.map((variant) => variant.size).filter(Boolean))]
    try {
      await this.prisma.product.create({
        data: { name, sku, category, categories: [category], priceRetail: groupPrice, priceWholesale: 0, stock, images: [], tags: [], colors, sizes, variants: variants as Prisma.InputJsonValue, active },
      })
    } catch {
      return { ok: false, reason: 'No se pudo crear. Probá de nuevo.' }
    }
    this.notOnWeb.delete(group.key)
    return { ok: true, category }
  }

  getJob() {
    return this.job ?? { state: 'none' }
  }

  /** Muestra qué cambiaría, sin tocar nada. */
  private async preview(onProgress: XubioProgress) {
    const plan = await this.buildPlan(onProgress, false)
    // Si se pudo leer, el aviso rojo de un error anterior ya no corresponde.
    await this.prisma.xubioConnection.updateMany({ where: { id: 'main' }, data: { lastError: null } })
    return { summary: plan.summary, changes: plan.changes.slice(0, LIST_LIMIT), xubioNotOnWebSample: plan.xubioNotOnWebSample, blockedSample: plan.blockedSample, lists: plan.lists }
  }

  private async autoSync() {
    if (this.running || this.job?.state === 'running') return
    // Si la última vez falló, no se reintenta enseguida (leer Xubio tarda ~11 minutos).
    if (Date.now() - this.lastAutoAttempt < AUTO_SYNC_MS) return
    this.running = true
    try {
      const connection = await this.prisma.xubioConnection.findUnique({ where: { id: 'main' }, select: { autoSync: true, lastSyncAt: true } })
      const due = !connection?.lastSyncAt || Date.now() - connection.lastSyncAt.getTime() >= AUTO_SYNC_MS - CHECK_MS
      if (connection?.autoSync && due) {
        this.lastAutoAttempt = Date.now()
        await this.runSync('automatic', undefined)
      }
    } catch (error) {
      this.logger.warn(`Stock automático desde Xubio falló: ${error instanceof Error ? error.message : error}`)
    } finally {
      this.running = false
    }
  }

  private async runSync(mode: 'manual' | 'automatic', onProgress: XubioProgress | undefined) {
    let plan: Plan
    try {
      plan = await this.buildPlan(onProgress, mode === 'manual')
    } catch (error) {
      await this.prisma.xubioConnection.updateMany({ where: { id: 'main' }, data: { lastError: error instanceof Error ? error.message : 'Error desconocido' } })
      throw error
    }

    let updatedProducts = 0
    let skippedBusy = 0
    for (const [id, update] of plan.updates) {
      const data: Prisma.ProductUpdateManyMutationInput = { stock: update.stock }
      if (update.variants) data.variants = update.variants as Prisma.InputJsonValue
      if (update.priceRetail !== undefined) data.priceRetail = update.priceRetail
      if (update.name !== undefined) data.name = update.name
      // Si justo se vendió o se editó el producto, no lo pisamos: se toma en la próxima vuelta.
      const changed = await this.prisma.product.updateMany({ where: { id, updatedAt: update.updatedAt, deletedAt: null }, data })
      if (changed.count) updatedProducts++
      else skippedBusy++
    }

    // Lo nuevo de Xubio entra visible, igual que al agregarlo a mano: sin foto y con "Consultar precio" hasta que le carguen el precio.
    // Si se parece a uno que ya está (mismo modelo con otro color o talle), no se crea solo: queda en la lista
    // "En Xubio pero no en la web" para que lo sumen a mano a ese producto y no quede la zapatilla repetida.
    const addedNew: string[] = []
    // Se usan los productos que ya se leyeron para armar el plan: leer la página entera otra vez pesa ~1 MB.
    const similar = similarityIndex(plan.onWeb)
    for (const group of [...this.notOnWeb.values()]) {
      if (similar(group)) continue
      const outcome = await this.createFromGroup(group, true)
      if (outcome.ok) addedNew.push(group.name)
    }
    if (addedNew.length) await this.log(`Se agregaron ${addedNew.length} productos nuevos de Xubio`, { names: addedNew.slice(0, 200) })

    const result = { ...plan.summary, updatedProducts, skippedBusy, addedNew: addedNew.length, mode, at: new Date().toISOString() }
    await this.prisma.xubioConnection.updateMany({ where: { id: 'main' }, data: { lastSyncAt: new Date(), lastResult: result as Prisma.InputJsonValue, lastError: null, memory: plan.memory as unknown as Prisma.InputJsonValue } })
    if (plan.summary.changes || mode === 'manual' || (plan.summary.pricesApplied && plan.summary.priceChanges) || (plan.summary.namesApplied && plan.summary.nameChanges)) await this.log('Stock actualizado desde Xubio', result)
    return result
  }

  private async buildPlan(onProgress: XubioProgress | undefined, useCache: boolean): Promise<Plan> {
    const client = await this.getClient()
    const key = this.client?.key ?? ''
    const cached = useCache && this.cache && this.cache.key === key && Date.now() - this.cache.at < CACHE_MS ? this.cache.data : null
    const data = cached ?? await client.fetchItems(onProgress)
    if (!cached) this.cache = { at: Date.now(), key, data }
    const { items, unmatchedStock } = data

    const byCode = new Map<string, number[]>()
    const byBarcode = new Map<string, number[]>()
    items.forEach((item, index) => {
      const code = loose(item.code)
      if (code) byCode.set(code, [...(byCode.get(code) ?? []), index])
      const barcode = loose(item.barcode)
      if (barcode) byBarcode.set(barcode, [...(byBarcode.get(barcode) ?? []), index])
    })

    const used = new Set<number>()
    const find = (keys: string[]) => {
      const found = new Set<number>()
      for (const key of keys.map(loose).filter(Boolean)) for (const index of byCode.get(key) ?? []) found.add(index)
      if (!found.size) for (const key of keys.map(loose).filter(Boolean)) for (const index of byBarcode.get(key) ?? []) found.add(index)
      return [...found]
    }
    const stockOf = (indexes: number[]) => indexes.reduce((sum, index) => sum + items[index].stock, 0)

    const products = await this.prisma.product.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true, sku: true, stock: true, variants: true, active: true, priceRetail: true, updatedAt: true },
    })

    // Ventas de la tienda que Xubio todavía no descontó: se restan para que el stock no "vuelva".
    const { memory, pendingFor } = await this.pendingWebSales(items, products, find)
    const xubioStock = (indexes: number[]) => Math.max(0, stockOf(indexes) - pendingFor(indexes))

    // Xubio manda en todo: stock, precio minorista ("02- Lista Nezha") y nombre se copian siempre.
    // Si no se pudo leer la lista de precios, los precios quedan como están.
    const priceInfo: XubioPriceInfo = data.priceInfo ?? { list: null, error: null, prices: 0 }
    const applyPrices = priceInfo.prices > 0
    const applyNames = true
    const priceOf = (indexes: number[]) => {
      for (const index of indexes) { const price = items[index].price; if (typeof price === 'number' && price > 0) return price }
      return null
    }

    const summary = { xubioProducts: items.length, matched: 0, changes: 0, unchanged: 0, notInXubio: 0, xubioNotOnWeb: 0, blockedNoPrice: 0, unreadable: unmatchedStock, pendingWebSales: 0, priceChanges: 0, nameChanges: 0, priceList: priceInfo.list, priceListError: priceInfo.error, pricesApplied: applyPrices, namesApplied: applyNames }
    const changes: Change[] = []
    const blockedSample: string[] = []
    const lists: Plan['lists'] = { notInXubio: [], xubioNotOnWeb: [], blocked: [], prices: [], names: [] }
    const variantLabel = (variant: any) => [variant?.color, variant?.size].filter(Boolean).join(' · ')
    const updates: Plan['updates'] = new Map()

    for (const product of products) {
      const variants = Array.isArray(product.variants) ? (product.variants as any[]).map((variant) => ({ ...variant })) : []
      const productChanges: Change[] = []
      const currentPrice = Number(product.priceRetail) || 0
      let total = 0
      // Precio y nombre que dice Xubio para este producto (null si no tiene).
      let newPrice: number | null = null
      let newName = ''
      let variantPriceChanged = false

      if (variants.length) {
        // Si Xubio tiene el producto entero con el mismo código que la web, ya está en la página
        // (cargado por talle): no se lo muestra como faltante, aunque su stock no se pueda repartir por talle.
        const productIndexes = find([product.sku])
        for (const index of productIndexes) used.add(index)
        const productLevelPrice = priceOf(productIndexes)
        const variantPrices: number[] = []
        const variantNames = new Set<string>()
        let matchedVariants = 0
        for (const variant of variants) {
          const indexes = find([variant?.sku, ...(Array.isArray(variant?.codes) ? variant.codes : [])])
          const before = Math.max(0, Math.floor(Number(variant?.stock) || 0))
          // Precio del talle: el suyo en Xubio o, si no tiene código propio, el del producto entero.
          const price = (indexes.length ? priceOf(indexes) : null) ?? productLevelPrice
          if (price !== null) {
            variantPrices.push(price)
            const shown = Number(variant?.priceRetail) > 0 ? Number(variant.priceRetail) : currentPrice
            if (Math.abs(shown - price) > 0.005) {
              variantPriceChanged = true
              if (applyPrices) variant.priceRetail = price
            }
          }
          if (!indexes.length) {
            summary.notInXubio++
            total += before
            if (lists.notInXubio.length < LIST_LIMIT) lists.notInXubio.push({ product: product.name, variant: variantLabel(variant), sku: String(variant?.sku ?? '') })
            continue
          }
          indexes.forEach((index) => used.add(index))
          variantNames.add(baseName(items[indexes[0]].name))
          matchedVariants++
          summary.matched++
          const after = xubioStock(indexes)
          total += after
          if (after === before) { summary.unchanged++; continue }
          productChanges.push({ productId: product.id, product: product.name, variant: [variant?.color, variant?.size].filter(Boolean).join(' · ') || String(variant?.sku ?? ''), code: items[indexes[0]].code, before, after })
          variant.stock = after
        }
        // El precio del producto (el que se ve en el catálogo) es el más bajo de sus talles.
        newPrice = variantPrices.length ? Math.min(...variantPrices) : null
        // Nombre: el de sus talles sin "(COLOR, TALLE)", solo si TODOS los talles están en Xubio y dicen lo mismo.
        // (El código del producto entero en Xubio suele ser de un color puntual: su nombre trae ese color.)
        newName = matchedVariants === variants.length && variantNames.size === 1 ? [...variantNames][0] : ''
      } else {
        const indexes = find([product.sku])
        if (!indexes.length) {
          summary.notInXubio++
          if (lists.notInXubio.length < LIST_LIMIT) lists.notInXubio.push({ product: product.name, variant: '', sku: product.sku })
          continue
        }
        indexes.forEach((index) => used.add(index))
        summary.matched++
        total = xubioStock(indexes)
        newPrice = priceOf(indexes)
        newName = items[indexes[0]].name.trim()
        if (total === product.stock) summary.unchanged++
        else productChanges.push({ productId: product.id, product: product.name, variant: '', code: items[indexes[0]].code, before: product.stock, after: total })
      }

      const priceChanged = newPrice !== null && (Math.abs(newPrice - currentPrice) > 0.005 || variantPriceChanged)
      if (priceChanged && newPrice !== null) {
        summary.priceChanges++
        if (lists.prices.length < LIST_LIMIT) lists.prices.push({ product: product.name, sku: product.sku, before: currentPrice, after: newPrice })
      }
      const nameChanged = Boolean(newName) && newName !== product.name.trim()
      if (nameChanged) {
        summary.nameChanges++
        if (lists.names.length < LIST_LIMIT) lists.names.push({ sku: product.sku, before: product.name, after: newName })
      }
      const writePrice = applyPrices && priceChanged && newPrice !== null
      const writeName = applyNames && nameChanged

      if (productChanges.length) {
        // Sin precio también se actualiza: en la tienda sale "Consultar precio" y el pedido se rechaza hasta que tenga precio.
        // Solo se cuentan para avisar en el panel.
        const finalPrice = writePrice ? newPrice! : currentPrice
        if (!(finalPrice > 0) && total > 0) {
          summary.blockedNoPrice++
          if (blockedSample.length < 50) blockedSample.push(product.name)
          if (lists.blocked.length < LIST_LIMIT) lists.blocked.push({ product: product.name, sku: product.sku, xubioStock: total })
        }
        summary.changes += productChanges.length
        changes.push(...productChanges)
      }
      if (!productChanges.length && !writePrice && !writeName) continue
      updates.set(product.id, {
        updatedAt: product.updatedAt,
        variants: variants.length && (productChanges.length || writePrice) ? variants : null,
        stock: total,
        ...(writePrice ? { priceRetail: newPrice! } : {}),
        ...(writeName ? { name: newName } : {}),
      })
    }

    const notOnWeb = items.filter((_, index) => !used.has(index))
    this.notOnWeb = groupNotOnWeb(notOnWeb)
    summary.xubioNotOnWeb = notOnWeb.length
    changes.sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before))

    lists.xubioNotOnWeb = [...this.notOnWeb.values()].slice(0, LIST_LIMIT).map((group) => ({ code: group.key, name: group.name, stock: group.items.reduce((total, item) => total + item.stock, 0), variants: group.items.length }))
    const byName = (a: { product: string }, b: { product: string }) => a.product.localeCompare(b.product, 'es')
    lists.notInXubio.sort(byName)
    lists.blocked.sort(byName)
    lists.prices.sort(byName)
    lists.names.sort((a, b) => a.before.localeCompare(b.before, 'es'))
    lists.xubioNotOnWeb.sort((a, b) => a.name.localeCompare(b.name, 'es'))

    summary.pendingWebSales = memory.pendingTotal
    return { summary, changes, updates, blockedSample, lists, memory: memory.next, onWeb: products, xubioNotOnWebSample: notOnWeb.slice(0, 50).map((item: XubioItem) => `${item.code} · ${item.name}`) }
  }

  /**
   * Cuenta lo vendido en la tienda que Xubio todavía no descontó.
   * Cuando facturan la venta en Xubio, el stock de Xubio baja: esa baja se toma como la venta de la tienda
   * (la más vieja primero) y se deja de restar, así no se descuenta dos veces.
   */
  private async pendingWebSales(
    items: XubioItem[],
    products: Array<{ id: string; sku: string; variants: unknown }>,
    find: (keys: string[]) => number[],
  ) {
    const row = await this.prisma.xubioConnection.findUnique({ where: { id: 'main' }, select: { memory: true } })
    const stored = row?.memory as XubioMemory | null | undefined
    const saved = stored && typeof stored === 'object' && typeof stored.since === 'string' ? stored : null
    const now = Date.now()
    // La primera vez se empieza a contar desde ahora: lo vendido antes ya lo resolvieron como siempre.
    const since = saved?.since ? new Date(saved.since).getTime() : now
    const from = new Date(Math.max(since, now - PENDING_DAYS * 24 * 60 * 60_000))
    const absorbed: Record<string, number> = { ...(saved?.absorbed ?? {}) }
    const lastStock = saved?.stock ?? {}

    const sales = saved ? await this.prisma.orderItem.findMany({
      where: { order: { deletedAt: null, status: { notIn: [...NO_STOCK_STATUSES] }, createdAt: { gte: from } } },
      select: { id: true, productId: true, variantSku: true, quantity: true },
      orderBy: { order: { createdAt: 'asc' } },
    }) : []

    const byId = new Map(products.map((product) => [product.id, product]))
    const keyOf = (indexes: number[]) => indexes.map((index) => loose(items[index].code)).sort().join('|')
    // Stock de Xubio por código (sumado si hay filas repetidas), para comparar con la última vez.
    const stock: Record<string, number> = {}
    for (const item of items) { const code = loose(item.code); if (code) stock[code] = (stock[code] ?? 0) + item.stock }
    const codesOf = (indexes: number[]) => [...new Set(indexes.map((index) => loose(items[index].code)).filter(Boolean))]
    const stockNow = (indexes: number[]) => codesOf(indexes).reduce((sum, code) => sum + (stock[code] ?? 0), 0)
    const stockBefore = (indexes: number[]) => {
      let sum = 0
      for (const code of codesOf(indexes)) {
        const value = lastStock[code]
        if (typeof value !== 'number') return null
        sum += value
      }
      return sum
    }

    // Agrupa las ventas por código de Xubio (el mismo talle puede venderse en varios pedidos).
    const groups = new Map<string, { indexes: number[]; lines: Array<{ id: string; quantity: number }> }>()
    for (const sale of sales) {
      const product = byId.get(sale.productId)
      if (!product) continue
      const variants = Array.isArray(product.variants) ? (product.variants as any[]) : []
      let keys: string[] = []
      if (variants.length) {
        const variant = variants.find((item) => sale.variantSku && String(item?.sku ?? '') === sale.variantSku)
        if (!variant) continue
        keys = [variant.sku, ...(Array.isArray(variant.codes) ? variant.codes : [])]
      } else {
        keys = [product.sku]
      }
      const indexes = find(keys)
      if (!indexes.length) continue
      const key = keyOf(indexes)
      const group = groups.get(key) ?? { indexes, lines: [] }
      group.lines.push({ id: sale.id, quantity: sale.quantity })
      groups.set(key, group)
    }

    const pendingByKey = new Map<string, number>()
    const nextAbsorbed: Record<string, number> = {}
    let pendingTotal = 0
    for (const [key, group] of groups) {
      const before = stockBefore(group.indexes)
      // Lo que bajó Xubio desde la última vez se toma como ventas de la tienda que ya facturaron.
      let drop = before === null ? 0 : Math.max(0, before - stockNow(group.indexes))
      let pending = 0
      for (const line of group.lines) {
        const done = Math.min(line.quantity, absorbed[line.id] ?? 0)
        const take = Math.min(line.quantity - done, drop)
        drop -= take
        nextAbsorbed[line.id] = done + take
        pending += line.quantity - done - take
      }
      if (pending > 0) pendingByKey.set(key, pending)
      pendingTotal += pending
    }

    return {
      memory: { pendingTotal, next: { since: new Date(since).toISOString(), stock, absorbed: nextAbsorbed } satisfies XubioMemory },
      pendingFor: (indexes: number[]) => pendingByKey.get(keyOf(indexes)) ?? 0,
    }
  }

  private async getClient() {
    const connection = await this.prisma.xubioConnection.findUnique({ where: { id: 'main' } })
    if (!connection) throw new NotFoundException('Primero conectá Xubio.')
    const key = `${connection.clientIdEnc}:${connection.secretEnc}`
    if (this.client?.key !== key) {
      let clientId: string, secret: string
      try {
        clientId = decrypt(connection.clientIdEnc)
        secret = decrypt(connection.secretEnc)
      } catch {
        throw new BadRequestException('No se pudieron leer las claves guardadas. Desconectá y volvé a conectar Xubio.')
      }
      this.client = { key, instance: new XubioClient(clientId, secret) }
    }
    return this.client.instance
  }

  private log(action: string, metadata: Record<string, unknown>) {
    return this.prisma.activityLog.create({ data: { action, entity: 'xubio', metadata: metadata as Prisma.InputJsonValue } }).catch(() => null)
  }
}

type NotOnWebGroup = { key: string; name: string; sku: string; items: Array<XubioItem & { color: string; size: string }> }

/**
 * En Xubio muchos productos van uno por talle/color: "ZAPATILLA X (NEGRO, 36)", "ZAPATILLA X (NEGRO, 37)".
 * Se juntan por el nombre sin el paréntesis para que en la página sea un producto con sus talles y colores.
 */
function groupNotOnWeb(items: XubioItem[]) {
  const byBase = new Map<string, Array<XubioItem & { base: string; color: string; size: string }>>()
  for (const item of items) {
    const name = item.name.trim() || item.code
    const match = name.match(/^(.*?)\s*\(([^()]*)\)\s*$/)
    const parts = match ? match[2].split(',').map((part) => part.trim()).filter(Boolean) : []
    const base = match && match[1].trim() && parts.length ? match[1].trim() : name
    const [color, size] = parts.length >= 2 ? [parts.slice(0, -1).join(', '), parts[parts.length - 1]] : ['', parts[0] ?? '']
    const key = foldText(base)
    byBase.set(key, [...(byBase.get(key) ?? []), { ...item, base, color, size }])
  }
  const groups = new Map<string, NotOnWebGroup>()
  for (const list of byBase.values()) {
    if (list.length === 1) {
      const [item] = list
      groups.set(item.code, { key: item.code, name: item.name.trim() || item.code, sku: item.code, items: [{ ...item, color: '', size: '' }] })
      continue
    }
    const key = `G:${list[0].base}`
    groups.set(key, { key, name: list[0].base, sku: groupSku(list.map((item) => item.code)), items: list.map(({ base: _base, ...item }) => item) })
  }
  return new Map([...groups.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name, 'es')))
}

/** Código del producto agrupado: la parte común de los códigos ("FI 1287149/36/1" y "FI 1287149/37/1" → "FI 1287149"). */
function groupSku(codes: string[]) {
  let prefix = codes[0] ?? ''
  for (const code of codes.slice(1)) while (prefix && !code.startsWith(prefix)) prefix = prefix.slice(0, -1)
  const trimmed = prefix.replace(/[^A-Za-z0-9]+[A-Za-z0-9]*$/, '').replace(/[^A-Za-z0-9]+$/, '')
  return trimmed.length >= 4 ? trimmed : `${codes[0]}-G`
}

const NAME_STOPWORDS = new Set(['ZAPATILLA', 'ZAPATILLAS', 'DE', 'LA', 'EL', 'LOS', 'LAS', 'CON', 'PARA', 'Y'])
const nameWords = (name: string) => new Set(foldText(String(name).replace(/\([^()]*\)\s*$/, '')).toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter((word) => word.length > 1 && !NAME_STOPWORDS.has(word)))
/** Código del modelo, sin talle ni color: "SKE 150510/UN/20" → "SKE150510". */
const modelCode = (code: unknown) => loose(String(code ?? '').split('/')[0])

/** Dice si un producto de Xubio parece el mismo modelo que uno de la página (por código de modelo o por nombre casi igual). */
function similarityIndex(products: Array<{ name: string; sku: string; variants: unknown }>) {
  const models = new Set<string>()
  const names = products.map((product) => nameWords(product.name))
  for (const product of products) {
    const codes = [product.sku, ...(Array.isArray(product.variants) ? (product.variants as any[]).map((variant) => variant?.sku) : [])]
    for (const code of codes) { const model = modelCode(code); if (model.length >= 5) models.add(model) }
  }
  return (group: NotOnWebGroup) => {
    if (group.items.some((item) => models.has(modelCode(item.code)))) return true
    const words = nameWords(group.name)
    if (words.size < 2) return false
    return names.some((other) => {
      if (other.size < 2) return false
      let shared = 0
      words.forEach((word) => { if (other.has(word)) shared++ })
      return shared / Math.min(words.size, other.size) >= 0.75
    })
  }
}

const loose = (value: unknown) => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
/** "ZAPATILLA X (NEGRO, 38)" → "ZAPATILLA X". */
const baseName = (name: string) => name.trim().replace(/\s*\([^()]*\)\s*$/, '').trim() || name.trim()

// Cifrado AES-256-GCM. La llave sale de XUBIO_ENCRYPTION_KEY o, si no está, del JWT_SECRET del servidor.
function key() {
  const base = process.env.XUBIO_ENCRYPTION_KEY || process.env.JWT_SECRET || 'dev-only-insecure-secret-change-me'
  return Buffer.from(hkdfSync('sha256', base, 'nezha-xubio', 'credentials', 32))
}

function encrypt(value: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(), iv)
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.')
}

function decrypt(value: string) {
  const [version, iv, tag, data] = value.split('.')
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('formato')
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'))
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8')
}
