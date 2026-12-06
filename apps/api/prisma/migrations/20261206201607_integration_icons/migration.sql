-- CreateTable
CREATE TABLE "integration_icons" (
    "sha256" TEXT NOT NULL,
    "deviceId" UUID NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "integration_icons_pkey" PRIMARY KEY ("sha256","deviceId")
);

-- CreateIndex
CREATE INDEX "integration_icons_deviceId_idx" ON "integration_icons"("deviceId");

-- AddForeignKey
ALTER TABLE "integration_icons" ADD CONSTRAINT "integration_icons_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
