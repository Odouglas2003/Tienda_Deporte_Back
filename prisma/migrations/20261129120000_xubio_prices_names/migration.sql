-- Copiar también el precio minorista ("02- Lista Nezha") y el nombre desde Xubio (apagado hasta que lo prendan).
ALTER TABLE "XubioConnection" ADD COLUMN "syncPrices" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "XubioConnection" ADD COLUMN "syncNames" BOOLEAN NOT NULL DEFAULT false;
