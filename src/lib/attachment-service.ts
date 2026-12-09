import { createHash } from "node:crypto";
import type { Database, Queryable } from "@/lib/db-types";

export const attachmentLimits = { bytes: 5 * 1024 * 1024, count: 10 } as const;
export class AttachmentNotFound extends Error {}
export class AttachmentInvalid extends Error {}
export class AttachmentConflict extends Error {}

export type AttachmentInfo = {
  id: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  createdAt: Date;
};

const infoColumns = `a.id, a.filename, a.mime_type AS "mimeType",
  a.byte_size AS "byteSize", a.sha256, a.created_at AS "createdAt"`;

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isPng(bytes: Buffer): boolean {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return false;
  let offset = 8, index = 0, hasData = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) return false;
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false;
    if (index === 0 && (type !== "IHDR" || length !== 13 || !bytes.readUInt32BE(offset + 8) || !bytes.readUInt32BE(offset + 12))) return false;
    if (type === "IDAT") hasData = true;
    if (type === "IEND") return length === 0 && hasData && end === bytes.length;
    offset = end;
    index++;
  }
  return false;
}

// Structural checks only: no image decoding or malware scanning.
function isJpeg(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let offset = 2, frame = false, scan = false, inScan = false, scanData = false;
  while (offset < bytes.length) {
    if (inScan && bytes[offset] !== 0xff) { offset++; scanData = true; continue; }
    if (bytes[offset++] !== 0xff) return false;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return false;
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) { scanData = true; continue; }
    if (marker === 0xd9) return frame && scan && scanData && offset === bytes.length;
    if (marker === 0 || marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return false;
    if (offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 8 || !bytes.readUInt16BE(offset + 3) || !bytes.readUInt16BE(offset + 5)) return false;
      frame = true;
    }
    offset += length;
    inScan = marker === 0xda;
    if (inScan) { if (!frame) return false; scan = true; }
  }
  return false;
}

export function validateAttachment(filename: string, mimeType: string, bytes: Buffer) {
  if (!bytes.length || bytes.length > attachmentLimits.bytes) throw new AttachmentInvalid("Soubor musí mít nejvýše 5 MiB.");
  const png = mimeType === "image/png" && /\.png$/i.test(filename) && isPng(bytes);
  const jpeg = mimeType === "image/jpeg" && /\.jpe?g$/i.test(filename) && isJpeg(bytes);
  if (!png && !jpeg) throw new AttachmentInvalid("Povolen je pouze platný PNG nebo JPEG s odpovídající příponou a typem.");
  const extension = png ? ".png" : ".jpg";
  const base = filename.replace(/\.(png|jpe?g)$/i, "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 150);
  const safeName = `${base || "priloha"}${extension}`;
  return { filename: safeName, mimeType, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function lockDraft(db: Queryable, userId: string, promotionId: string, revisionId: string) {
  const result = await db.query<{ workspaceId: string; currentId: string; role: string; operation: string; locked: boolean }>(
    `SELECT p.workspace_id AS "workspaceId", p.current_revision_id AS "currentId",
            m.role, r.revision_operation AS operation,
            (EXISTS (SELECT 1 FROM approval_requests q WHERE q.revision_id = r.id)
              OR EXISTS (SELECT 1 FROM approval_requests q WHERE q.promotion_id = p.id AND q.status = 'IN_APPROVAL')
              OR EXISTS (SELECT 1 FROM agency_acceptances q WHERE q.promotion_id = p.id
                         AND q.status IN ('NOT_SENT', 'RECEIVED', 'NEEDS_INFORMATION'))) AS locked
       FROM promotions p JOIN memberships m ON m.workspace_id = p.workspace_id AND m.user_id = $1
       JOIN promotion_revisions r ON r.id = p.current_revision_id AND r.promotion_id = p.id AND r.workspace_id = p.workspace_id
      WHERE p.id = $2
        AND (m.scope_mode = 'WORKSPACE' OR (
          m.scope_mode = 'CHAINS'
          AND EXISTS (
            SELECT 1 FROM promotion_revision_stores prs
             WHERE prs.promotion_revision_id = r.id AND prs.workspace_id = p.workspace_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM promotion_revision_stores prs
             WHERE prs.promotion_revision_id = r.id AND prs.workspace_id = p.workspace_id
               AND NOT EXISTS (
                 SELECT 1 FROM membership_chain_scopes mcs
                  WHERE mcs.membership_id = m.id AND mcs.workspace_id = p.workspace_id
                    AND mcs.chain_id = prs.chain_id
               )
          )
        ))
      FOR UPDATE OF p, m`,
    [userId, promotionId],
  );
  const row = result.rows[0];
  if (!row || !["requester", "client_admin"].includes(row.role)) throw new AttachmentNotFound();
  if (row.currentId !== revisionId || row.locked || row.operation === "CANCEL") throw new AttachmentNotFound();
  return row.workspaceId;
}

export async function uploadAttachment(db: Database, userId: string, promotionId: string, revisionId: string, filename: string, mimeType: string, bytes: Buffer) {
  const valid = validateAttachment(filename, mimeType, bytes);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const workspaceId = await lockDraft(client, userId, promotionId, revisionId);
    const count = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM promotion_revision_attachments WHERE revision_id = $1", [revisionId]);
    if (count.rows[0].count >= attachmentLimits.count) throw new AttachmentConflict("Revize může mít nejvýše 10 příloh.");
    const inserted = await client.query<AttachmentInfo>(
      `INSERT INTO promotion_attachments (workspace_id, promotion_id, filename, mime_type, byte_size, sha256, bytes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id, filename, mime_type AS "mimeType", byte_size AS "byteSize", sha256, created_at AS "createdAt"`,
      [workspaceId, promotionId, valid.filename, valid.mimeType, bytes.length, valid.sha256, bytes, userId],
    );
    await client.query("INSERT INTO promotion_revision_attachments (workspace_id, promotion_id, revision_id, attachment_id) VALUES ($1,$2,$3,$4)", [workspaceId, promotionId, revisionId, inserted.rows[0].id]);
    await client.query("COMMIT");
    return inserted.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function removeAttachment(db: Database, userId: string, promotionId: string, revisionId: string, attachmentId: string) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const workspaceId = await lockDraft(client, userId, promotionId, revisionId);
    const result = await client.query(
      "DELETE FROM promotion_revision_attachments WHERE workspace_id=$1 AND promotion_id=$2 AND revision_id=$3 AND attachment_id=$4 RETURNING attachment_id",
      [workspaceId, promotionId, revisionId, attachmentId],
    );
    if (!result.rows.length) throw new AttachmentNotFound();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

// Agency visibility deliberately requires the current effective accepted revision, not merely an old acceptance.
function clientAccess(revisionExpression: string) {
  return `EXISTS (
    SELECT 1 FROM memberships m
     WHERE m.workspace_id = p.workspace_id AND m.user_id = $1
       AND (m.scope_mode = 'WORKSPACE' OR (
         m.scope_mode = 'CHAINS'
         AND EXISTS (
           SELECT 1 FROM promotion_revision_stores prs
            WHERE prs.promotion_revision_id = ${revisionExpression} AND prs.workspace_id = p.workspace_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM promotion_revision_stores prs
            WHERE prs.promotion_revision_id = ${revisionExpression} AND prs.workspace_id = p.workspace_id
              AND NOT EXISTS (
                SELECT 1 FROM membership_chain_scopes mcs
                 WHERE mcs.membership_id = m.id AND mcs.workspace_id = p.workspace_id
                   AND mcs.chain_id = prs.chain_id
              )
         )
       ))
  )`;
}
const agencyAccess = `p.accepted_revision_id = l.revision_id
  AND EXISTS (SELECT 1 FROM agency_workspace_assignments aw
    JOIN agency_memberships am ON am.user_id = aw.coordinator_user_id AND am.role = 'agency_coordinator'
    WHERE aw.workspace_id = p.workspace_id AND aw.coordinator_user_id = $1)
  AND EXISTS (SELECT 1 FROM approval_requests ar JOIN agency_acceptances aa
    ON aa.revision_id = ar.revision_id AND aa.promotion_id = ar.promotion_id AND aa.workspace_id = ar.workspace_id
    WHERE ar.revision_id = l.revision_id AND ar.promotion_id = p.id AND ar.workspace_id = p.workspace_id
      AND ar.status = 'APPROVED' AND aa.status = 'ACCEPTED')`;

export async function listAttachments(db: Queryable, userId: string, promotionId: string, revisionId: string, agency = false) {
  const visible = await db.query(
    `SELECT 1 FROM promotions p JOIN promotion_revisions r ON r.promotion_id = p.id AND r.workspace_id = p.workspace_id
     WHERE p.id = $2 AND r.id = $3 AND ${agency
      ? `p.accepted_revision_id = r.id AND EXISTS (SELECT 1 FROM agency_workspace_assignments aw JOIN agency_memberships am
           ON am.user_id = aw.coordinator_user_id AND am.role = 'agency_coordinator'
           WHERE aw.workspace_id = p.workspace_id AND aw.coordinator_user_id = $1)
         AND EXISTS (SELECT 1 FROM approval_requests ar JOIN agency_acceptances aa ON aa.revision_id = ar.revision_id
           AND aa.promotion_id = ar.promotion_id AND aa.workspace_id = ar.workspace_id
           WHERE ar.revision_id = r.id AND ar.promotion_id = p.id AND ar.workspace_id = p.workspace_id
             AND ar.status = 'APPROVED' AND aa.status = 'ACCEPTED')`
      : clientAccess("r.id")}`,
    [userId, promotionId, revisionId],
  );
  if (!visible.rows.length) throw new AttachmentNotFound();
  const result = await db.query<AttachmentInfo>(
    `SELECT ${infoColumns} FROM promotion_revision_attachments l
     JOIN promotions p ON p.id = l.promotion_id AND p.workspace_id = l.workspace_id
     JOIN promotion_attachments a ON a.id = l.attachment_id AND a.promotion_id = l.promotion_id AND a.workspace_id = l.workspace_id
     WHERE p.id = $2 AND l.revision_id = $3 AND ${agency ? agencyAccess : clientAccess("l.revision_id")}
     ORDER BY a.created_at, a.id LIMIT 10`,
    [userId, promotionId, revisionId],
  );
  return result.rows;
}

export async function downloadAttachment(db: Queryable, userId: string, attachmentId: string, agency = false) {
  const result = await db.query<AttachmentInfo & { bytes: Buffer }>(
    `SELECT ${infoColumns}, a.bytes FROM promotion_attachments a
     JOIN promotion_revision_attachments l ON l.attachment_id = a.id AND l.promotion_id = a.promotion_id AND l.workspace_id = a.workspace_id
     JOIN promotions p ON p.id = l.promotion_id AND p.workspace_id = l.workspace_id
     WHERE a.id = $2 AND ${agency ? agencyAccess : clientAccess("l.revision_id")} LIMIT 1`,
    [userId, attachmentId],
  );
  if (!result.rows[0]) throw new AttachmentNotFound();
  return result.rows[0];
}
