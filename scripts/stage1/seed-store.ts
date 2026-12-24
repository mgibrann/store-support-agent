// Adds the two made-up customers and their orders to Medusa.
import { call, customer, order } from '../shared/shop-data.ts'

const existing = await call('GET', '/admin/customers?q=demo.example')
if (existing.count > 0) {
  console.log('Demo data is already there.')
  process.exit(0)
}

const andi = await customer('Andi', 'Contoh')
await order(andi, [['Ceramic Mug', 3], ['Linen Tote', 1]], 'Standard', 'delivered')
await order(andi, [['Desk Lamp', 1]], 'Express', 'shipped')
await order(andi, [['Notebook', 2], ['Water Bottle', 1]], 'Standard', 'paid')
const sari = await customer('Sari', 'Misal')
await order(sari, [['Wool Socks', 2]], 'Standard', 'delivered')
