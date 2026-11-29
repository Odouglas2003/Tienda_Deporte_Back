import { BadRequestException, ServiceUnavailableException } from '@nestjs/common'
import { randomUUID } from 'crypto'

/**
 * Fotos de productos en Supabase Storage (no dentro de la base: con varias fotos por producto
 * la base se llenaría y la tienda cargaría lento). Se suben ya achicadas desde el panel.
 * Necesita SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en el servidor.
 */
const BUCKET = 'productos'
const MAX_BYTES = 4 * 1024 * 1024
const TYPES: Record<string, string> = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png' }

let bucketReady = false

function config() {
  const url = (process.env.SUPABASE_URL ?? '').replace(/\/+$/, '')
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  if (!url || !key) throw new ServiceUnavailableException('Todavía no está configurado dónde guardar las fotos. Avisale a Octa.')
  return { url, headers: { Authorization: `Bearer ${key}`, apikey: key } }
}

async function ensureBucket(url: string, headers: Record<string, string>) {
  if (bucketReady) return
  const response = await fetch(`${url}/storage/v1/bucket`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: BUCKET, name: BUCKET, public: true, file_size_limit: MAX_BYTES, allowed_mime_types: Object.keys(TYPES) }),
  })
  // Si ya existe, Supabase responde con error "already exists": está bien.
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    if (!/exist|duplicate/i.test(text)) throw new ServiceUnavailableException('No se pudo preparar el lugar de las fotos. Probá de nuevo en un rato.')
  }
  bucketReady = true
}

export async function uploadProductImage(dataUrl: unknown) {
  const match = typeof dataUrl === 'string' ? dataUrl.match(/^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/) : null
  if (!match) throw new BadRequestException('La foto tiene que ser JPG, PNG o WebP.')
  const bytes = Buffer.from(match[2], 'base64')
  if (!bytes.length) throw new BadRequestException('La foto está vacía.')
  if (bytes.length > MAX_BYTES) throw new BadRequestException('La foto es muy pesada (máximo 4 MB).')

  const { url, headers } = config()
  await ensureBucket(url, headers)
  const name = `${new Date().toISOString().slice(0, 7)}/${randomUUID()}.${TYPES[match[1]]}`
  const response = await fetch(`${url}/storage/v1/object/${BUCKET}/${name}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': match[1], 'Cache-Control': 'public, max-age=31536000, immutable' },
    body: bytes,
  })
  if (!response.ok) throw new ServiceUnavailableException('No se pudo guardar la foto. Probá de nuevo.')
  return { url: `${url}/storage/v1/object/public/${BUCKET}/${name}` }
}
