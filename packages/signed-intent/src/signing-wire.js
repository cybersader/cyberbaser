// Shared byte framing; the legacy publisher still uses its synchronous HMAC.
import { canonicalJson } from './intent.js';

export const STATEMENT_DOMAIN = 'cyberbaser.publisher-statement.v1';
export const statementText = (body) => `${STATEMENT_DOMAIN}\n${canonicalJson(body)}`;

export const ED25519_APPROVAL_DOMAIN = 'cyberbaser.publish-approval.ed25519.v1\n';
export const ENROLL_PROOF_DOMAIN = 'cyberbaser.enroll-proof.v1';
export const ENROLL_CONFIRM_DOMAIN = 'cyberbaser.enroll-confirm.v1';

export const enrollProofText = (publisher, key) => `${ENROLL_PROOF_DOMAIN}\n${publisher}\n${canonicalJson(key)}`;
export const enrollConfirmText = (publisher, digestHex) => `${ENROLL_CONFIRM_DOMAIN}\n${publisher}\n${digestHex}`;
