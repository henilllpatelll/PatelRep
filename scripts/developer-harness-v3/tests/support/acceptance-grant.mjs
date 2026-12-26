// Test support: an UNSIGNED acceptance grant for a synthetic authority. The real one is built and signed on the owner's device by the grant tool.
import { randomBytes } from 'node:crypto'
import { ACCEPTANCE_ROLE, deploymentIdentity, grantTemplate } from '../../transports/acceptance-scope.mjs'

/** @param {{gate:string, calls:{port:string, op:string, args:object}[], baseline:string, authority:object, notBefore:number, notAfter:number, grantId?:string}} o */
export function prepareAcceptanceGrant({ gate, calls, baseline, authority, notBefore, notAfter, grantId = `acc-${randomBytes(8).toString('hex')}` }) {
  return grantTemplate({ grantId, gate, baseline, identity: deploymentIdentity(authority), principalSid: authority.provisioning.roles[ACCEPTANCE_ROLE].sid, notBefore, notAfter, calls })
}
