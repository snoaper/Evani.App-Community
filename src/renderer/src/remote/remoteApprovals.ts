// The phone page's one approval store (phoneApprovalStore.ts) on the live connection to the PC. Pictures
// are held as in-memory blob addresses (the page's CSP allows img-src blob:), revoked when a request ends.

import { client } from './remoteApi'
import { createApprovalStore } from './phoneApprovalStore'
import { createAdminApprovalStore } from './adminApprovalStore'

// Owner-approved admin work (adminApprovalStore.ts): its own calls on the same connection.
export const adminApprovalStore = createAdminApprovalStore({ call: (method, args) => client.call(method, args), on: (channel, cb) => client.on(channel, cb) })

export const approvalStore = createApprovalStore({
  client: { call: (method, args) => client.call(method, args), on: (channel, cb) => client.on(channel, cb) },
  makeUrl: (bytes, mime) => URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime })),
  revokeUrl: (url) => URL.revokeObjectURL(url)
})
