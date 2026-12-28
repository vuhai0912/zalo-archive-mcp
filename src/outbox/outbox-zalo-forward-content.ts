import type { DatabaseSync } from "node:sqlite";
import { isProvisionalMsgId } from "../storage/provisional-message-id-twin.js";
import type { OutboxItem } from "../storage/outbox-store.js";
import type { ForwardPhotoSource } from "../zalo/zca-forward-photo-by-renew-link-api.js";

/**
 * Nội dung một mục chuyển tiếp gửi được bằng API chuyển tiếp của Zalo, hoặc null = gửi kiểu thường (tin chữ / tải file từ kho
 * lên) tới từng nơi. Đo trên Zalo Web 2026-12-08, định dạng chữ theo Zalo PC 26.12.20 + một lần gửi thật 2026-12-26:
 *
 * - `many` - tin chữ (không nhắc tên, không trả lời): một lần gọi cho nhiều nơi, `msgType` "1" (zca-forward-to-many-api.ts).
 *   Chữ trơn: `msgInfo` = `{ message }`. Chữ có định dạng (đậm, màu...) của một tin gốc: xem `styledForwardOf`.
 * - `photo` - MỘT ảnh lẻ của tin gốc: Zalo không tải ảnh lên lại mà cấp link mới cho từng nơi nhận rồi chuyển tiếp
 *   (zca-forward-photo-by-renew-link-api.ts). Lấy link + kích thước từ `content` của tin gốc trong kho; link gốc hết hạn thì
 *   Zalo từ chối cấp link, vòng gửi tự quay về tải ảnh từ kho lên.
 *
 * Chùm nhiều ảnh (để vẫn thành một chùm), video, file, gif, hình vẽ: luôn gửi kiểu thường.
 */
export type ZaloForwardContent =
  | { kind: "many"; msgType: string; msgInfo: Record<string, unknown>; decorLog?: Record<string, unknown> }
  | { kind: "photo"; photo: ForwardPhotoSource };

const TEXT_MSG_TYPE = "1";
const PHOTO_MSG_TYPE = "chat.photo";

export function zaloForwardContentOf(db: DatabaseSync, item: OutboxItem): ZaloForwardContent | null {
  if (item.files.length === 0) {
    if (!item.text.trim() || item.mentions.length > 0 || item.replyTo !== null) return null;
    return item.styles.length > 0 ? styledForwardOf(db, item) : { kind: "many", msgType: TEXT_MSG_TYPE, msgInfo: { message: item.text } };
  }
  if (item.files.length !== 1 || item.forwardOf === null || item.text.trim()) return null;
  const row = db.prepare("SELECT msg_type, raw_json FROM messages WHERE id = ?").get(item.forwardOf) as
    | { msg_type: string; raw_json: string | null }
    | undefined;
  if (row?.msg_type !== PHOTO_MSG_TYPE || !row.raw_json) return null;
  const photo = photoSourceOf(row.raw_json);
  return photo ? { kind: "photo", photo } : null;
}

/** Loại `reference` "tin chuyển tiếp" của Zalo */
const FORWARD_REFERENCE_TYPE = 3;
/** Nguồn tin và bậc chuyển tiếp ghi trong `reference` / `decorLog`, đúng như lần gửi thật giữ được định dạng */
const FORWARD_LOG_SOURCE = 1;
const FORWARD_LEVEL = 1;

/**
 * Chữ có định dạng: định dạng nằm ở `rtfProps` = chuỗi JSON cùng dạng `content.params` của tin gốc. Để ở `textProperties` (ô của
 * lệnh gửi thường) thì Zalo lặng lẽ bỏ hết định dạng, vẫn báo gửi thành công.
 *
 * Luôn kèm `reference` + `decorLog` trỏ về tin gốc như Zalo PC. Không dẫn được tới tin gốc (lời nhắn kèm, tin gốc đã xóa khỏi kho,
 * tin từ điện thoại chỉ có mã tạm) thì trả null: chưa đo Zalo có giữ định dạng khi thiếu hai ô này không, mà mất định dạng thì
 * không có lỗi nào báo; gửi kiểu thường chắc chắn giữ.
 */
function styledForwardOf(db: DatabaseSync, item: OutboxItem): ZaloForwardContent | null {
  if (item.forwardOf === null) return null;
  const row = db.prepare("SELECT msg_id, sent_at FROM messages WHERE id = ?").get(item.forwardOf) as { msg_id: string; sent_at: string } | undefined;
  if (!row || isProvisionalMsgId(row.msg_id)) return null;
  const source = { id: row.msg_id, ts: Date.parse(row.sent_at) };
  const reference = { type: FORWARD_REFERENCE_TYPE, data: JSON.stringify({ ...source, logSrcType: FORWARD_LOG_SOURCE, fwLvl: FORWARD_LEVEL }) };
  const logged = { st: FORWARD_LOG_SOURCE, ...source };
  return {
    kind: "many",
    msgType: TEXT_MSG_TYPE,
    msgInfo: { message: item.text, rtfProps: JSON.stringify({ styles: item.styles, ver: 0 }), reference: JSON.stringify(reference) },
    decorLog: { fw: { pmsg: logged, rmsg: logged, fwLvl: FORWARD_LEVEL } },
  };
}

const httpsUrl = (v: unknown): string => (typeof v === "string" && v.startsWith("https://") ? v : "");
/** Số dương (Zalo có lúc trả số dưới dạng chuỗi) */
const positive = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Ảnh trong dữ liệu gốc của tin: `content.href` (link thường), `content.thumb` (ảnh nhỏ), `content.params` là chuỗi JSON có
 * `hd`, `width`, `height`, `hdSize`. Như Zalo Web: link chính là bản HD nếu có. Thiếu link hay kích thước thì trả null.
 */
function photoSourceOf(rawJson: string): ForwardPhotoSource | null {
  try {
    const content = (JSON.parse(rawJson) as { content?: Record<string, unknown> }).content;
    if (!content || typeof content !== "object") return null;
    const params = (typeof content.params === "string" ? JSON.parse(content.params) : {}) as Record<string, unknown>;
    const href = httpsUrl(content.href);
    const hdUrl = httpsUrl(params.hd);
    const oriUrl = hdUrl || href;
    const thumbUrl = httpsUrl(content.thumb) || href;
    const width = positive(params.width);
    const height = positive(params.height);
    if (!oriUrl || !thumbUrl || width === null || height === null) return null;
    return { oriUrl, thumbUrl, hdUrl, width, height, hdSize: positive(params.hdSize) };
  } catch {
    return null;
  }
}
