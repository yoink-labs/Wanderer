/** Trip files (attachments) and receipts. */
import { ApiError } from "../../http";
import { expenseIds } from "../../../shared/tripCosts";
import { INLINE_IMAGE_BYTES } from "../../../../cli/lib/catalog.mjs";
import {
  clear,
  defined,
  destructive,
  expenseRef,
  fileRef,
  fileView,
  placeRef,
  reservationRef,
  sharedPlaceRef,
  sharedReservationRef,
  type Bundle,
  type Handler,
  type Row,
} from "../shared";
import { bytesToBase64, uploadAll, uploadFile } from "../upload";

function expenseLinks(b: Bundle, a: Row) {
  if (a.expense_ids && a.expense) throw new ApiError(400, "invalid_link", "Choose expense or expense_ids.");
  if (a.expense_ids) return { expense_ids: a.expense_ids.map((ref: string) => expenseRef(b, ref).id) as string[] };
  if (a.expense) return { expense_id: a.expense === "none" ? null : String(expenseRef(b, a.expense).id) };
  return {};
}

export const fileHandlers: Record<string, Handler> = {
  async files_list(ctx, a) {
    const b = await ctx.bundle();
    const reservation = a.reservation ? reservationRef(b, a.reservation).id : undefined;
    const expense = a.expense ? expenseRef(b, a.expense).id : undefined;
    const place = a.place ? placeRef(b, a.place).id : undefined;
    return b.attachments
      .filter((f) => (!a.kind || f.kind === a.kind) && (!reservation || f.reservation_id === reservation) && (!expense || expenseIds(f).includes(expense)) && (!place || f.place_id === place))
      .map((f) => fileView(b, f));
  },
  async files_add(ctx, a) {
    const b = await ctx.bundle();
    const row = await uploadFile(ctx, b, a.file, {
      kind: a.kind, name: a.name, note: a.note,
      reservation_id: a.reservation ? sharedReservationRef(b, a.reservation).id : undefined,
      ...expenseLinks(b, a),
      place_id: a.place ? sharedPlaceRef(b, a.place).id : undefined,
    });
    return row.trip_id ? fileView(b, row) : row;
  },
  async files_update(ctx, a) {
    const b = await ctx.bundle();
    const f = fileRef(b, a.file);
    const link = (ref: string | undefined, resolve: (ref: string) => Row) => (ref === undefined ? undefined : ref === "none" ? null : resolve(ref).id);
    const body = defined({
      kind: a.kind, name: a.name, note: a.note === undefined ? undefined : clear(a.note),
      reservation_id: link(a.reservation, (ref) => sharedReservationRef(b, ref)),
      ...expenseLinks(b, a),
      place_id: link(a.place, (ref) => sharedPlaceRef(b, ref)),
    });
    const row = await ctx.write("PATCH", `${ctx.base(b)}/attachments/${f.id}`, body);
    return row.trip_id ? fileView(b, row) : row;
  },
  async files_get(ctx, a) {
    const b = await ctx.bundle();
    const f = fileRef(b, a.file);
    const { url } = await ctx.get(`${ctx.base(b)}/attachments/${f.id}/url`);
    const result: Row = { ...fileView(b, f), url, url_expires_in: 3600 };
    // Small images come back inline as image content; larger ones only as the link.
    if (String(f.mime_type ?? "").startsWith("image/") && Number(f.size_bytes ?? 0) <= INLINE_IMAGE_BYTES) {
      // Access was checked by the REST call above; read the bytes for image content.
      const object = await ctx.env.MEDIA.get(f.storage_path);
      if (object && object.size <= INLINE_IMAGE_BYTES) result.data_base64 = bytesToBase64(new Uint8Array(await object.arrayBuffer()));
    }
    return result;
  },
  async files_remove(ctx, a) {
    const b = await ctx.bundle();
    const f = fileRef(b, a.file);
    return destructive(ctx, `Delete the file "${f.name}"`, fileView(b, f), () => ctx.write("DELETE", `${ctx.base(b)}/attachments/${f.id}`));
  },
  async receipts_add(ctx, a) {
    const b = await ctx.bundle();
    const links = expenseLinks(b, a);
    const ids = expenseIds(links);
    if (!ids.length) throw new ApiError(400, "invalid_link", "Choose at least one expense for this receipt.");
    const rows = await uploadAll(ctx, b, a.files, { kind: "receipt", ...links });
    const expenses = ids.map(id => ({ id, title: b.expenses.find(e => e.id === id)?.title }));
    return { expense: expenses[0], expenses, attached: rows.map((f) => ({ id: f.id, name: f.name })) };
  },
  async receipts_list(ctx, a) {
    const b = await ctx.bundle();
    const expense = a.expense ? expenseRef(b, a.expense).id : undefined;
    return b.attachments.filter((f) => (expense ? expenseIds(f).includes(expense) : f.kind === "receipt" || f.expense_id)).map((f) => fileView(b, f));
  },
};
