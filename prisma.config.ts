import { definePrismaConfig } from 'prisma/config'
import { defineConfig, postgres16, postgresDriver } from '@prisma/orm-postgres/config'

// For the prisma commands only. The service itself reads src/config.ts.
export default definePrismaConfig({
  orm: defineConfig({
    contract: { path: './src/prisma/contract.prisma', requiredCapabilities: [...postgres16, ...postgresDriver] },
    db: { connection: process.env.DATABASE_URL },
  }),
})
