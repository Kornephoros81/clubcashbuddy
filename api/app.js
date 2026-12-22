import { createClient } from "@supabase/supabase-js";
import { buildRevenueReportPayload } from "./_lib/reporting.js";

const BRANDING_IMAGES_BUCKET = "branding-assets";
const BRANDING_IMAGE_OBJECT = "app-logo";
const PRODUCT_IMAGES_BUCKET = "product-images";
const PRODUCT_IMAGE_MAX_BYTES = 600 * 1024;
const PRODUCT_IMAGE_ALLOWED_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
]);

function json(res, status, body) {
  res.status(status).setHeader("Content-Type", "application/json");
  res.send(JSON.stringify(body));
}

function setCacheHeaders(res, value) {
  res.setHeader("Cache-Control", value);
  res.setHeader("CDN-Cache-Control", value);
  res.setHeader("Vercel-CDN-Cache-Control", value);
}

function getServiceClient() {
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  }
  return createClient(url, serviceKey, { auth: { persistSession: false } });
}

function extractBearerToken(req) {
  const auth = req.headers.authorization || "";
  if (!auth.startsWith("Bearer ")) return null;
  return auth.slice(7).trim() || null;
}

function compactText(value, maxLength = 4000) {
  const text = String(value ?? "").trim();
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength);
}

function normalizeUuid(value) {
  const text = String(value ?? "").trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text)
    ? text
    : null;
}

function normalizeSyncFailurePayload(body, deviceId) {
  const payload = body?.payload && typeof body.payload === "object" ? body.payload : {};
  const isCancel = Object.prototype.hasOwnProperty.call(payload, "cancel_tx_id");
  const queueId = Number(body?.queue_id ?? 0);
  const operation = body?.operation === "book" || body?.operation === "cancel"
    ? body.operation
    : isCancel
      ? "cancel"
      : payload.product_id || Object.prototype.hasOwnProperty.call(payload, "amount")
        ? "book"
        : "unknown";

  const nextRetryAtMs = Number(body?.next_retry_at ?? body?.nextRetryAt ?? 0);
  const nextRetryAt = Number.isFinite(nextRetryAtMs) && nextRetryAtMs > 0
    ? new Date(nextRetryAtMs).toISOString()
    : null;

  return {
    device_id: deviceId,
    client_queue_id: Number.isFinite(queueId) && queueId > 0 ? queueId : null,
    client_tx_id: compactText(payload.client_tx_id, 120) || null,
    operation,
    member_id: normalizeUuid(payload.member_id),
    product_id: normalizeUuid(payload.product_id),
    amount: Number.isFinite(Number(payload.amount)) ? Number(payload.amount) : null,
    transaction_type: compactText(payload.transaction_type, 80) || null,
    note: compactText(payload.note, 500) || null,
    payload,
    error_message: compactText(body?.error_message ?? body?.lastError ?? body?.error, 4000) || "Unbekannter Sync-Fehler",
    retry_class: body?.retry_class === "fatal" || body?.retry_class === "retryable" ? body.retry_class : null,
    attempts: Math.max(0, Math.min(100000, Number(body?.attempts ?? 0) || 0)),
    next_retry_at: nextRetryAt,
  };
}

function normalizeQueueStatus(body = {}) {
  const source = body?.queue_status && typeof body.queue_status === "object"
    ? body.queue_status
    : body;
  const toCount = (value) => {
    const n = Math.floor(Number(value ?? 0));
    return Number.isFinite(n) && n > 0 ? Math.min(n, 1000000) : 0;
  };

  return {
    pending_count: toCount(source.pending_count ?? source.pendingCount),
    failed_count: toCount(source.failed_count ?? source.failedCount),
    total_count: toCount(source.total_count ?? source.totalCount),
    fatal_failed_count: toCount(source.fatal_failed_count ?? source.fatalFailedCount),
    retryable_failed_count: toCount(source.retryable_failed_count ?? source.retryableFailedCount),
  };
}

function normalizeSyncMetrics(body = {}) {
  const source = getSyncMetricSource(body);
  const toCount = (value) => {
    if (value === undefined || value === null || value === "") return null;
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= 0 ? Math.min(n, 1000000) : null;
  };
  const toDuration = (value) => {
    if (value === undefined || value === null || value === "") return null;
    const n = Math.round(Number(value));
    return Number.isFinite(n) && n >= 0 ? Math.min(n, 24 * 60 * 60 * 1000) : null;
  };
  const durationMs = toDuration(source.duration_ms ?? source.durationMs);
  const successCount = toCount(source.success_count ?? source.successCount ?? source.processed_count ?? source.processedCount);
  const attemptedCount = toCount(source.attempted_count ?? source.attemptedCount);
  const failedCount = toCount(source.failed_count ?? source.failedCount);
  const avgItemMsRaw = source.avg_item_ms ?? source.avgItemMs;
  const avgItemMs = Number.isFinite(Number(avgItemMsRaw)) && Number(avgItemMsRaw) >= 0
    ? Math.min(Number(avgItemMsRaw), 24 * 60 * 60 * 1000)
    : null;

  return {
    last_sync_duration_ms: durationMs,
    last_sync_attempted_count: attemptedCount,
    last_sync_success_count: successCount,
    last_sync_failed_count: failedCount,
    last_sync_book_count: toCount(source.book_count ?? source.bookCount),
    last_sync_cancel_count: toCount(source.cancel_count ?? source.cancelCount),
    last_sync_batch_count: toCount(source.batch_count ?? source.batchCount),
    last_sync_avg_item_ms: avgItemMs,
    last_sync_error_message: compactText(source.error_message ?? source.errorMessage, 4000) || null,
  };
}

function getSyncMetricSource(body = {}) {
  return body?.sync_metrics && typeof body.sync_metrics === "object"
    ? body.sync_metrics
    : body;
}

function normalizeIsoTimestamp(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

async function upsertDeviceSyncStatus(supabase, deviceId, body = {}, extra = {}) {
  const nowIso = new Date().toISOString();
  const status = normalizeQueueStatus(body);
  const metricSource = getSyncMetricSource(body);
  const metrics = normalizeSyncMetrics(body);
  const metricPayload = Object.fromEntries(
    Object.entries(metrics).filter(([, value]) => value !== null)
  );
  const explicitSyncMetrics = body?.sync_metrics && typeof body.sync_metrics === "object";
  if (
    explicitSyncMetrics &&
    (
      Object.prototype.hasOwnProperty.call(metricSource, "error_message") ||
      Object.prototype.hasOwnProperty.call(metricSource, "errorMessage")
    )
  ) {
    metricPayload.last_sync_error_message = metrics.last_sync_error_message;
  }
  const syncStartedAt = normalizeIsoTimestamp(metricSource.started_at ?? metricSource.startedAt);
  const syncFinishedAt = normalizeIsoTimestamp(metricSource.finished_at ?? metricSource.finishedAt);
  if (syncStartedAt) metricPayload.last_sync_started_at = syncStartedAt;
  if (syncFinishedAt) metricPayload.last_sync_finished_at = syncFinishedAt;
  if (metrics.last_sync_success_count !== null) {
    metricPayload.last_sync_processed_count = metrics.last_sync_success_count;
  }
  const payload = {
    device_id: deviceId,
    ...status,
    ...metricPayload,
    last_queue_report_at: nowIso,
    updated_at: nowIso,
    ...extra,
  };

  const { error } = await supabase
    .from("device_sync_status")
    .upsert(payload, { onConflict: "device_id" });
  if (error) throw error;

  const { error: seenError } = await supabase
    .from("kiosk_devices")
    .update({ last_seen_at: nowIso })
    .eq("id", deviceId);
  if (seenError) throw seenError;
}

async function insertSyncPerformanceSample(supabase, deviceId, body = {}) {
  if (!(body?.sync_metrics && typeof body.sync_metrics === "object")) return;
  const metricSource = getSyncMetricSource(body);
  const metrics = normalizeSyncMetrics(body);
  if (metrics.last_sync_duration_ms === null) return;
  const attemptedCount = metrics.last_sync_attempted_count ?? 0;
  const successCount = metrics.last_sync_success_count ?? 0;
  const failedCount = metrics.last_sync_failed_count ?? Math.max(0, attemptedCount - successCount);
  if (attemptedCount <= 0 && successCount <= 0 && failedCount <= 0) return;

  const measuredAt = normalizeIsoTimestamp(metricSource.finished_at ?? metricSource.finishedAt) ?? new Date().toISOString();
  const { error } = await supabase
    .from("device_sync_performance_samples")
    .insert({
      device_id: deviceId,
      measured_at: measuredAt,
      duration_ms: metrics.last_sync_duration_ms,
      attempted_count: attemptedCount,
      success_count: successCount,
      failed_count: failedCount,
      book_count: metrics.last_sync_book_count ?? 0,
      cancel_count: metrics.last_sync_cancel_count ?? 0,
      batch_count: metrics.last_sync_batch_count ?? 0,
      avg_item_ms: metrics.last_sync_avg_item_ms,
      error_message: metrics.last_sync_error_message,
      source: "device",
    });
  if (error) throw error;
}

async function stampBookingDeviceTrace(supabase, txId, deviceId) {
  if (!txId || !deviceId) return null;

  const { error: txError } = await supabase
    .from("transactions")
    .update({
      device_id: deviceId,
      device_id_snapshot: deviceId,
    })
    .eq("id", txId);
  if (txError) return txError;

  const { error: moveError } = await supabase
    .from("inventory_movements")
    .update({
      device_id: deviceId,
      device_id_snapshot: deviceId,
    })
    .eq("transaction_id", txId)
    .eq("reason", "sale")
    .is("device_id", null);
  if (moveError) return moveError;

  return null;
}

async function loadMemberPinMap(supabase, memberIds) {
  const ids = Array.isArray(memberIds) ? memberIds.filter(Boolean) : [];
  if (!ids.length) return new Map();

  const { data, error } = await supabase
    .from("member_pins")
    .select("member_id, pin_plain")
    .in("member_id", ids);
  if (error) throw error;

  return new Map(
    (data ?? []).map((row) => [
      row.member_id,
      String(row.pin_plain ?? "").trim().length > 0,
    ]),
  );
}

async function readRevenueRowsPaginated(supabase, token, start, end, options = {}) {
  const pageSize = Math.max(1, Math.min(5000, Number(options.pageSize ?? 1000)));
  const maxPages = Math.max(1, Math.min(500, Number(options.maxPages ?? 200)));
  const rows = [];
  let offset = 0;
  let truncated = false;

  for (let page = 0; page < maxPages; page += 1) {
    const { data, error } = await supabase.rpc("api_admin_get_revenue_report_period", {
      p_token: token,
      p_start: start,
      p_end: end,
      p_limit: pageSize,
      p_offset: offset,
    });
    if (error) throw error;

    const batch = Array.isArray(data) ? data : [];
    rows.push(...batch);
    if (batch.length < pageSize) {
      return { rows, truncated: false };
    }
    offset += pageSize;
  }

  truncated = true;
  return { rows, truncated };
}

async function verifyDevice(req) {
  const token = extractBearerToken(req);
  if (!token) return { ok: false, status: 401, error: "Missing bearer token" };

  const supabase = getServiceClient();
  const { data: deviceRows, error: verifyError } = await supabase.rpc("app_verify_device_session", {
    p_token: token,
  });
  if (!verifyError) {
    const deviceId = Array.isArray(deviceRows) ? deviceRows[0]?.device_id : null;
    if (!deviceId) return { ok: false, status: 403, error: "Unauthorized device" };
    return { ok: true, deviceId };
  }
  if (verifyError.code !== "PGRST202") {
    return { ok: false, status: 403, error: "Invalid device session" };
  }

  // DB noch ohne app_verify_device_session (Migration nicht angewendet): Fallback.
  const { data: sessionRows, error: sessionError } = await supabase.rpc("app_apply_session", {
    p_token: token,
  });
  const session = Array.isArray(sessionRows) ? sessionRows[0] : null;
  if (sessionError || !session || session.role !== "device" || session.actor_type !== "device") {
    return { ok: false, status: 403, error: "Invalid device session" };
  }

  const { data: device, error: deviceError } = await supabase
    .from("kiosk_devices")
    .select("id, active")
    .eq("id", session.actor_id)
    .eq("active", true)
    .maybeSingle();

  if (deviceError || !device) return { ok: false, status: 403, error: "Unauthorized device" };
  return { ok: true, deviceId: device.id };
}

function normalizePin(v) {
  return String(v || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 4);
}

function getProductImageObjectPath(productId) {
  return `products/${String(productId ?? "").trim()}`;
}

function buildProductImageUrl(supabase, row) {
  const path = String(row?.product_image_path ?? "").trim();
  if (path) {
    const { data } = supabase.storage.from(PRODUCT_IMAGES_BUCKET).getPublicUrl(path);
    const base = data?.publicUrl ?? null;
    if (!base) return null;
    const version = row?.product_image_version ?? null;
    return version ? `${base}?v=${encodeURIComponent(String(version))}` : base;
  }

  const raw = String(row?.product_image_data_url ?? "").trim();
  return raw || null;
}

function buildBrandingImageUrl(supabase, bustToken = null) {
  const { data } = supabase.storage.from(BRANDING_IMAGES_BUCKET).getPublicUrl(BRANDING_IMAGE_OBJECT);
  const base = data?.publicUrl ?? null;
  if (!base) return null;
  return bustToken ? `${base}?v=${encodeURIComponent(String(bustToken))}` : base;
}

async function markComplimentaryProductTransactions(supabase, memberId, transactionIds = null) {
  let query = supabase
    .from("transactions")
    .select("id,amount,product_id")
    .eq("member_id", memberId)
    .is("settled_at", null)
    .not("product_id", "is", null);

  if (Array.isArray(transactionIds)) {
    const ids = transactionIds.filter(Boolean);
    if (!ids.length) return { count: 0, adjustedCents: 0 };
    query = query.in("id", ids);
  }

  const { data: rows, error: readError } = await query;
  if (readError) throw readError;

  const targetRows = Array.isArray(rows) ? rows : [];
  const ids = targetRows.map((row) => row.id).filter(Boolean);
  if (!ids.length) return { count: 0, adjustedCents: 0 };

  const oldAmountSum = targetRows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0);
  const { error: updateError } = await supabase
    .from("transactions")
    .update({ amount: 0, transaction_type: "complimentary_product" })
    .in("id", ids);
  if (updateError) throw updateError;

  const balanceAdjustment = -oldAmountSum;
  if (balanceAdjustment !== 0) {
    // Atomar relativ anpassen: paralleles Buchen/Stornieren desselben Mitglieds
    // darf zwischen Lesen und Schreiben nicht verloren gehen.
    const { error: balanceError } = await supabase.rpc("adjust_member_balance", {
      p_member_id: memberId,
      p_delta: balanceAdjustment,
    });
    if (balanceError) throw balanceError;
  }

  return { count: ids.length, adjustedCents: balanceAdjustment };
}

async function loadCostPriceOnlyMemberIds(supabase) {
  const { data, error } = await supabase
    .from("members")
    .select("id")
    .eq("is_guest", true)
    .eq("cost_price_only", true);
  if (error || !Array.isArray(data)) return new Set();
  return new Set(data.map((row) => row.id));
}

async function verifyAdminSession(req) {
  return verifyAdminToken(extractBearerToken(req));
}

async function verifyAdminToken(token) {
  if (!token || typeof token !== "string") return { ok: false, status: 401, error: "Unauthorized" };

  const supabase = getServiceClient();
  const { data: rows, error } = await supabase.rpc("app_apply_session", { p_token: token });
  const ctx = Array.isArray(rows) ? rows[0] : null;
  if (error || !ctx || ctx.role !== "admin") {
    return { ok: false, status: 403, error: "Forbidden" };
  }
  return { ok: true, token };
}

function parseImageDataUrl(dataUrl) {
  const raw = String(dataUrl ?? "");
  const m = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error("Ungueltiges Bildformat");
  const mime = m[1].toLowerCase();
  if (!PRODUCT_IMAGE_ALLOWED_MIME.has(mime)) {
    throw new Error("Dateityp nicht erlaubt");
  }
  const bytes = Buffer.from(m[2], "base64");
  if (!bytes.length) throw new Error("Leeres Bild");
  if (bytes.length > PRODUCT_IMAGE_MAX_BYTES) {
    throw new Error("Bild ist zu gross (max 600 KB)");
  }
  return { bytes, mime };
}

async function ensureBrandingImageBucket(supabase) {
  const { data } = await supabase.storage.getBucket(BRANDING_IMAGES_BUCKET);
  if (data) return;
  const { error } = await supabase.storage.createBucket(BRANDING_IMAGES_BUCKET, {
    public: true,
    fileSizeLimit: PRODUCT_IMAGE_MAX_BYTES,
  });
  if (error && !String(error.message || "").toLowerCase().includes("already exists")) {
    throw error;
  }
}

async function ensureProductImageBucket(supabase) {
  const { data } = await supabase.storage.getBucket(PRODUCT_IMAGES_BUCKET);
  if (data) return;
  const { error } = await supabase.storage.createBucket(PRODUCT_IMAGES_BUCKET, {
    public: true,
    fileSizeLimit: PRODUCT_IMAGE_MAX_BYTES,
  });
  if (error && !String(error.message || "").toLowerCase().includes("already exists")) {
    throw error;
  }
}

async function persistProductImageAsset(supabase, productId, imageDataUrl) {
  const { bytes, mime } = parseImageDataUrl(imageDataUrl);
  await ensureProductImageBucket(supabase);

  const objectPath = getProductImageObjectPath(productId);
  const version = Date.now();
  const { error: uploadError } = await supabase.storage
    .from(PRODUCT_IMAGES_BUCKET)
    .upload(objectPath, bytes, {
      contentType: mime,
      upsert: true,
      cacheControl: "31536000",
    });
  if (uploadError) {
    throw new Error(uploadError.message || "Upload failed");
  }

  const { error: updateError } = await supabase
    .from("products")
    .update({
      product_image_path: objectPath,
      product_image_version: version,
      product_image_data_url: null,
    })
    .eq("id", productId);
  if (updateError) {
    throw new Error(updateError.message || "Save failed");
  }

  return {
    product_image_path: objectPath,
    product_image_version: version,
    product_image_data_url: null,
    image_url: buildProductImageUrl(supabase, {
      product_image_path: objectPath,
      product_image_version: version,
    }),
  };
}

async function migrateLegacyProductImage(supabase, row) {
  if (!row?.id) return row;
  const hasStoragePath = String(row.product_image_path ?? "").trim().length > 0;
  const legacyDataUrl = String(row.product_image_data_url ?? "").trim();
  if (hasStoragePath || !legacyDataUrl) {
    return row;
  }

  try {
    const migrated = await persistProductImageAsset(supabase, row.id, legacyDataUrl);
    return {
      ...row,
      ...migrated,
    };
  } catch (error) {
    console.error("[migrateLegacyProductImage]", row.id, error);
    return row;
  }
}

async function migrateLegacyProductImages(supabase, rows) {
  const list = Array.isArray(rows) ? rows : [];
  const migrated = [];
  for (const row of list) {
    migrated.push(await migrateLegacyProductImage(supabase, row));
  }
  return migrated;
}

const ADMIN_RPC_ACTIONS = {
  get_inventory_snapshot: {
    fn: "api_admin_get_inventory_snapshot",
    args: (token) => ({ p_token: token }),
  },
  apply_inventory_count: {
    fn: "api_admin_apply_inventory_count",
    args: (token, p) => ({ p_token: token, p_items: p.items ?? [], p_note: p.note ?? null }),
  },
  get_inventory_adjustments_period: {
    fn: "api_admin_get_inventory_adjustments_period",
    args: (token, p) => ({ p_token: token, p_start: p.start, p_end: p.end }),
  },
  get_all_bookings_grouped: {
    fn: "api_admin_get_all_bookings_grouped",
    args: (token, p) => ({ p_token: token, p_start: p.start, p_end: p.end }),
  },
  get_cancellations_report_period: {
    fn: "api_admin_get_cancellations_report_period",
    args: (token, p) => ({ p_token: token, p_start: p.start, p_end: p.end }),
  },
  get_settlements_report_period: {
    fn: "api_admin_get_settlements_report_period",
    args: (token, p) => ({ p_token: token, p_start: p.start, p_end: p.end }),
  },
  get_revenue_report_period: {
    fn: "api_admin_get_revenue_report_period",
    args: (token, p) => ({
      p_token: token,
      p_start: p.start,
      p_end: p.end,
      p_limit: p.limit ?? null,
      p_offset: p.offset ?? 0,
    }),
  },
  get_complimentary_report_period: {
    fn: "api_admin_get_complimentary_report_period",
    args: (token, p) => ({
      p_token: token,
      p_start: p.start,
      p_end: p.end,
      p_limit: p.limit ?? null,
      p_offset: p.offset ?? 0,
    }),
  },
  get_product_activity_report: {
    fn: "api_admin_get_product_activity_report",
    args: (token, p) => ({
      p_token: token,
      p_start: p.start,
      p_end: p.end,
    }),
  },
  get_order_suggestions: {
    fn: "api_admin_get_order_suggestions",
    args: (token, p) => ({
      p_token: token,
      p_horizon_days: p.horizon_days ?? 60,
      p_safety_percent: p.safety_percent ?? 20,
    }),
  },
  get_branding_settings: {
    fn: "api_admin_get_branding_settings",
    args: (token) => ({ p_token: token }),
  },
  upsert_branding_settings: {
    fn: "api_admin_upsert_branding_settings",
    args: (token, p) => ({
      p_token: token,
      p_app_title: p.app_title ?? null,
      p_logo_url: p.logo_url ?? null,
    }),
  },
  list_app_users: {
    fn: "api_admin_list_app_users",
    args: (token) => ({ p_token: token }),
  },
  create_app_user: {
    fn: "api_admin_create_app_user",
    args: (token, p) => ({
      p_token: token,
      p_username: p.username,
      p_password: p.password,
      p_is_admin: p.is_admin ?? true,
      p_active: p.active ?? true,
    }),
  },
  update_app_user: {
    fn: "api_admin_update_app_user",
    args: (token, p) => ({
      p_token: token,
      p_user_id: p.user_id,
      p_username: p.username ?? null,
      p_password: p.password ?? null,
      p_is_admin: p.is_admin ?? null,
      p_active: p.active ?? null,
    }),
  },
  list_kiosk_devices: {
    fn: "api_admin_list_kiosk_devices",
    args: (token) => ({ p_token: token }),
  },
  create_kiosk_device: {
    fn: "api_admin_create_kiosk_device",
    args: (token, p) => ({
      p_token: token,
      p_name: p.name,
      p_device_key: p.device_key,
      p_active: p.active ?? true,
    }),
  },
  create_device_pairing_code: {
    fn: "api_admin_create_device_pairing_code",
    args: (token, p) => ({
      p_token: token,
      p_device_id: p.device_id,
      p_ttl_minutes: p.ttl_minutes ?? 5,
    }),
  },
  get_performance_metrics: {
    fn: "api_admin_get_performance_metrics",
    args: (token) => ({ p_token: token }),
  },
  list_sync_performance_samples: {
    fn: "api_admin_list_sync_performance_samples",
    args: (token, p) => ({
      p_token: token,
      p_hours: p.hours ?? 24,
      p_limit: p.limit ?? 200,
    }),
  },
  list_device_sync_status: {
    fn: "api_admin_list_device_sync_status",
    args: (token) => ({ p_token: token }),
  },
  enqueue_device_sync_command: {
    fn: "api_admin_enqueue_device_sync_command",
    args: (token, p) => ({
      p_token: token,
      p_device_id: p.device_id ?? null,
    }),
  },
  enqueue_device_queue_delete_command: {
    fn: "api_admin_enqueue_device_queue_delete_command",
    args: (token, p) => ({
      p_token: token,
      p_device_id: p.device_id,
      p_client_queue_id: p.client_queue_id,
      p_client_tx_id: p.client_tx_id ?? null,
    }),
  },
  prune_device_sync_errors: {
    fn: "api_admin_prune_device_sync_errors",
    args: (token, p) => ({
      p_token: token,
      p_days: p.days ?? 180,
    }),
  },
  list_device_sync_errors: {
    fn: "api_admin_list_device_sync_errors",
    args: (token, p) => ({
      p_token: token,
      p_limit: p.limit ?? 200,
      p_device_id: p.device_id ?? null,
      p_since: p.since ?? null,
    }),
  },
  cancel_transaction: {
    fn: "api_admin_cancel_transaction",
    args: (token, p) => ({
      p_token: token,
      p_cancel_tx_id: p.cancel_tx_id ?? null,
      p_member_id: p.member_id ?? null,
      p_product_id: p.product_id ?? null,
      p_note: p.note ?? null,
    }),
  },
  mark_transaction_complimentary: {
    fn: "api_admin_mark_transaction_complimentary",
    args: (token, p) => ({
      p_token: token,
      p_transaction_id: p.transaction_id,
    }),
  },
  book_free_amount: {
    fn: "api_admin_book_free_amount",
    args: (token, p) => ({
      p_token: token,
      p_member_id: p.member_id,
      p_amount_cents: p.amount_cents,
      p_note: p.note ?? null,
    }),
  },
  perform_monthly_settlement: {
    fn: "api_admin_perform_monthly_settlement",
    args: (token) => ({ p_token: token }),
  },
  perform_member_settlement: {
    fn: "api_admin_perform_member_settlement_v2",
    args: (token, p) => ({ p_token: token, p_member_id: p.member_id }),
  },
  list_members_balances: {
    fn: "api_admin_list_members_balances",
    args: (token) => ({ p_token: token }),
  },
  list_archived_members: {
    fn: "api_admin_list_archived_members",
    args: (token) => ({ p_token: token }),
  },
  find_archived_member_candidates: {
    fn: "api_admin_find_archived_member_candidates",
    args: (token, p) => ({
      p_token: token,
      p_firstname: p.firstname ?? "",
      p_lastname: p.lastname ?? "",
    }),
  },
  archive_member: {
    fn: "api_admin_archive_member",
    args: (token, p) => ({ p_token: token, p_member_id: p.member_id }),
  },
  restore_archived_member: {
    fn: "api_admin_restore_archived_member",
    args: (token, p) => ({ p_token: token, p_member_id: p.member_id }),
  },
  list_member_pins: {
    fn: "api_admin_list_member_pins",
    args: (token) => ({ p_token: token }),
  },
  upsert_member_pin: {
    fn: "api_admin_upsert_member_pin",
    args: (token, p) => ({ p_token: token, p_member_id: p.member_id, p_pin_plain: p.pin_plain }),
  },
  delete_member_pin: {
    fn: "api_admin_delete_member_pin",
    args: (token, p) => ({ p_token: token, p_member_id: p.member_id }),
  },
  stats_sales_trend: {
    fn: "api_admin_stats_sales_trend",
    args: (token, p) => ({ p_token: token, p_range: p.range ?? "30d" }),
  },
  stats_top_products_period: {
    fn: "api_admin_stats_top_products_period",
    args: (token, p) => ({ p_token: token, p_range: p.range ?? "30d" }),
  },
  stats_activity_heatmap_period: {
    fn: "api_admin_stats_activity_heatmap_period",
    args: (token, p) => ({ p_token: token, p_range: p.range ?? "30d" }),
  },
  stats_active_members_period: {
    fn: "api_admin_stats_active_members_period",
    args: (token, p) => ({ p_token: token, p_range: p.range ?? "30d" }),
  },
};

const loginAttempts = new Map();
const LOGIN_RATE_LIMIT_MAX = 5;
const LOGIN_RATE_LIMIT_WINDOW_MS = 60_000;

function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.firstAt > LOGIN_RATE_LIMIT_WINDOW_MS) {
    loginAttempts.set(ip, { count: 1, firstAt: now });
    return true;
  }
  entry.count += 1;
  return entry.count <= LOGIN_RATE_LIMIT_MAX;
}

async function handleRoute(route, req, res) {
  const supabase = getServiceClient();
  const body = req.body || {};

  if (route === "admin-login") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const ip =
      req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
      req.socket?.remoteAddress ||
      "unknown";
    if (!checkLoginRateLimit(ip)) {
      return json(res, 429, { error: "Zu viele Anmeldeversuche. Bitte warte eine Minute." });
    }
    const { username, password } = body;
    if (!username || !password) return json(res, 400, { error: "username and password are required" });
    const debugAuth = String(req.headers["x-debug-auth"] ?? "").trim() === "1";

    const { data: token, error: loginError } = await supabase.rpc("app_login_user", {
      p_username: String(username),
      p_password: String(password),
      p_ttl_hours: 12,
    });
    if (loginError || !token) {
      return json(res, 401, {
        error: "Unauthorized",
        details: loginError?.message ?? null,
        code: loginError?.code ?? null,
      });
    }

    const { data: ctxRows, error: ctxError } = await supabase.rpc("app_apply_session", {
      p_token: token,
    });
    const ctx = Array.isArray(ctxRows) ? ctxRows[0] : null;
    if (ctxError || !ctx || ctx.role !== "admin") {
      await supabase.rpc("app_logout", { p_token: token });
      const reason = ctxError
        ? "APP_APPLY_SESSION_ERROR"
        : !ctx
          ? "NO_SESSION_CONTEXT"
          : "ROLE_NOT_ADMIN";
      return json(res, 403, {
        error: "Forbidden",
        reason,
        ...(debugAuth
          ? {
            debug: {
              username: String(username),
              ctx: ctx ?? null,
              ctx_error: ctxError
                ? {
                  message: ctxError.message ?? null,
                  code: ctxError.code ?? null,
                  details: ctxError.details ?? null,
                  hint: ctxError.hint ?? null,
                }
                : null,
            },
          }
          : {}),
      });
    }

    return json(res, 200, {
      token,
      actor_type: ctx.actor_type,
      actor_id: ctx.actor_id,
      role: ctx.role,
    });
  }

  if (route === "admin-logout") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const token = extractBearerToken(req);
    if (!token) return json(res, 200, { success: true });
    await supabase.rpc("app_logout", { p_token: token });
    return json(res, 200, { success: true });
  }

  if (route === "admin-members") {
    const token = extractBearerToken(req);
    if (!token) return json(res, 401, { error: "Unauthorized" });

    if (req.method === "GET") {
      const { data, error } = await supabase.rpc("api_admin_list_members_token", { p_token: token });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 200, data ?? []);
    }
    if (req.method === "POST") {
      if (!body.firstname || !body.lastname) return json(res, 400, { error: "Missing firstname/lastname" });
      const { data, error } = await supabase.rpc("api_admin_create_member", {
        p_token: token,
        p_firstname: body.firstname,
        p_lastname: body.lastname,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 201, data);
    }
    if (req.method === "PATCH") {
      if (!body.id) return json(res, 400, { error: "Missing id" });
      const { data, error } = await supabase.rpc("api_admin_update_member", {
        p_token: token,
        p_id: body.id,
        p_firstname: body.firstname ?? null,
        p_lastname: body.lastname ?? null,
        p_balance: body.balance ?? null,
        p_active: body.active ?? null,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 200, data);
    }
    if (req.method === "DELETE") {
      if (!body.id) return json(res, 400, { error: "Missing id" });
      const { data, error } = await supabase.rpc("api_admin_archive_member", {
        p_token: token,
        p_member_id: body.id,
      });
      if (error) return json(res, 400, { error: error.message || "Archivieren fehlgeschlagen" });
      return json(res, 200, data ?? { success: true });
    }
    return json(res, 405, { error: "Method not allowed" });
  }

  if (route === "admin-products") {
    const token = extractBearerToken(req);
    if (!token) return json(res, 401, { error: "Unauthorized" });

    if (req.method === "GET") {
      const { data, error } = await supabase.rpc("api_admin_list_products", { p_token: token });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      const baseRows = Array.isArray(data) ? data : [];
      const ids = baseRows.map((p) => p.id).filter(Boolean);
      let imageById = new Map();
      if (ids.length) {
        const { data: imageRows, error: imageError } = await supabase
          .from("products")
          .select("id,revenue_neutral,product_image_data_url,product_image_path,product_image_version")
          .in("id", ids);
        if (imageError) return json(res, 500, { error: imageError.message || "Image query failed" });
        const hydratedRows = await migrateLegacyProductImages(supabase, imageRows ?? []);
        imageById = new Map(hydratedRows.map((r) => [r.id, r]));
      }
      const rows = baseRows.map((p) => ({
        ...p,
        revenue_neutral: Boolean(imageById.get(p.id)?.revenue_neutral),
        image_url: buildProductImageUrl(supabase, imageById.get(p.id)),
      }));
      return json(res, 200, rows);
    }
    if (req.method === "POST") {
      const { data, error } = await supabase.rpc("api_admin_create_product", {
        p_token: token,
        p_name: body.name ?? "Neu",
        p_price: body.price ?? 0,
        p_guest_price: body.guest_price ?? 0,
        p_category: body.category ?? "Sonstiges",
        p_active: body.active ?? true,
        p_inventoried: body.inventoried ?? true,
        p_last_purchase_price_cents: body.last_purchase_price_cents ?? 0,
        p_mhd_sale_enabled: body.mhd_sale_enabled ?? false,
        p_package_size: body.package_size ?? null,
        p_revenue_neutral: body.revenue_neutral ?? false,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 201, data);
    }
    if (req.method === "PATCH") {
      if (!body.id) return json(res, 400, { error: "Missing id" });
      const { data, error } = await supabase.rpc("api_admin_update_product", {
        p_token: token,
        p_id: body.id,
        p_name: body.name ?? null,
        p_price: body.price ?? null,
        p_guest_price: body.guest_price ?? null,
        p_category: body.category ?? null,
        p_active: body.active ?? null,
        p_inventoried: body.inventoried ?? null,
        p_last_purchase_price_cents: body.last_purchase_price_cents ?? null,
        p_mhd_sale_enabled: body.mhd_sale_enabled ?? null,
        p_package_size: Object.prototype.hasOwnProperty.call(body, "package_size") ? body.package_size : null,
        p_revenue_neutral: Object.prototype.hasOwnProperty.call(body, "revenue_neutral") ? body.revenue_neutral : null,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 200, data);
    }
    if (req.method === "DELETE") {
      if (!body.id) return json(res, 400, { error: "Missing id" });
      const { error } = await supabase.rpc("api_admin_delete_product", {
        p_token: token,
        p_product_id: body.id,
        p_force: body.force ?? false,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return res.status(204).end();
    }
    return json(res, 405, { error: "Method not allowed" });
  }

  if (route === "admin-products-batch") {
    if (req.method !== "PATCH") return json(res, 405, { error: "Method not allowed" });
    const token = extractBearerToken(req);
    if (!token) return json(res, 401, { error: "Unauthorized" });
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) return json(res, 400, { error: "items are required" });

    const updatedItems = [];
    for (const item of items) {
      if (!item?.id) continue;
      const { data, error } = await supabase.rpc("api_admin_update_product", {
        p_token: token,
        p_id: item.id,
        p_name: item.name ?? null,
        p_price: item.price ?? null,
        p_guest_price: item.guest_price ?? null,
        p_category: item.category ?? null,
        p_active: item.active ?? null,
        p_inventoried: item.inventoried ?? null,
        p_last_purchase_price_cents: item.last_purchase_price_cents ?? null,
        p_mhd_sale_enabled: item.mhd_sale_enabled ?? null,
        p_package_size: Object.prototype.hasOwnProperty.call(item, "package_size") ? item.package_size : null,
        p_revenue_neutral: Object.prototype.hasOwnProperty.call(item, "revenue_neutral") ? item.revenue_neutral : null,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      updatedItems.push(data);
    }

    return json(res, 200, { items: updatedItems });
  }

  if (route === "admin-product-categories") {
    const token = extractBearerToken(req);
    if (!token) return json(res, 401, { error: "Unauthorized" });

    if (req.method === "GET") {
      const { data, error } = await supabase.rpc("api_admin_list_product_categories", {
        p_token: token,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 200, data ?? []);
    }

    if (req.method === "POST") {
      const name = String(body.name ?? "").trim();
      if (!name) return json(res, 400, { error: "Missing name" });
      const { data, error } = await supabase.rpc("api_admin_create_product_category", {
        p_token: token,
        p_name: name,
        p_active: body.active ?? true,
        p_sort_order: body.sort_order ?? 0,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 201, data);
    }

    if (req.method === "PATCH") {
      if (!body.id) return json(res, 400, { error: "Missing id" });
      const { data, error } = await supabase.rpc("api_admin_update_product_category", {
        p_token: token,
        p_id: body.id,
        p_name: body.name ?? null,
        p_active: body.active ?? null,
        p_sort_order: body.sort_order ?? null,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 200, data);
    }

    return json(res, 405, { error: "Method not allowed" });
  }

  if (route === "admin-product-image") {
    if (req.method !== "POST" && req.method !== "DELETE") {
      return json(res, 405, { error: "Method not allowed" });
    }
    const admin = await verifyAdminSession(req);
    if (!admin.ok) return json(res, admin.status, { error: admin.error });

    const productId = String(body.product_id ?? "").trim();
    if (!productId) return json(res, 400, { error: "product_id is required" });

    if (req.method === "DELETE") {
      const objectPath = getProductImageObjectPath(productId);
      await ensureProductImageBucket(supabase).catch(() => {});
      await supabase.storage.from(PRODUCT_IMAGES_BUCKET).remove([objectPath]).catch(() => {});
      const { data, error } = await supabase
        .from("products")
        .update({
          product_image_data_url: null,
          product_image_path: null,
          product_image_version: null,
        })
        .eq("id", productId);
      const { data: productRow, error: productError } = await supabase
        .from("products")
        .select("id,name,price,guest_price,category,active,inventoried,mhd_sale_enabled,package_size,last_purchase_price_cents,product_image_data_url,product_image_path,product_image_version")
        .eq("id", productId)
        .maybeSingle();
      if (error) return json(res, 500, { error: error.message || "Delete failed" });
      if (productError) return json(res, 500, { error: productError.message || "Product query failed" });
      return json(res, 200, {
        ...(productRow
          ? {
            id: productRow.id,
            name: productRow.name,
            price: productRow.price,
            guest_price: productRow.guest_price,
            category: productRow.category,
            active: productRow.active,
            inventoried: productRow.inventoried,
            mhd_sale_enabled: productRow.mhd_sale_enabled,
            package_size: productRow.package_size,
            last_purchase_price_cents: productRow.last_purchase_price_cents,
            image_url: buildProductImageUrl(supabase, productRow),
          }
          : {}),
      });
    }

    try {
      const imageDataUrl = String(body.image_data_url ?? "").trim();
      const saved = await persistProductImageAsset(supabase, productId, imageDataUrl);
      const { data: productRow, error: productError } = await supabase
        .from("products")
        .select("id,name,price,guest_price,category,active,inventoried,mhd_sale_enabled,package_size,last_purchase_price_cents,product_image_data_url,product_image_path,product_image_version")
        .eq("id", productId)
        .maybeSingle();
      if (productError) return json(res, 500, { error: productError.message || "Product query failed" });
      return json(res, 200, {
        ...(productRow
          ? {
            id: productRow.id,
            name: productRow.name,
            price: productRow.price,
            guest_price: productRow.guest_price,
            category: productRow.category,
            active: productRow.active,
            inventoried: productRow.inventoried,
            mhd_sale_enabled: productRow.mhd_sale_enabled,
            package_size: productRow.package_size,
            last_purchase_price_cents: productRow.last_purchase_price_cents,
            image_url: buildProductImageUrl(supabase, productRow) ?? saved.image_url,
          }
          : { id: productId, image_url: saved.image_url }),
      });
    } catch (err) {
      return json(res, 400, { error: err?.message || "Invalid image payload" });
    }
  }

  if (route === "admin-branding-logo") {
    if (req.method !== "POST" && req.method !== "DELETE") {
      return json(res, 405, { error: "Method not allowed" });
    }
    const admin = await verifyAdminSession(req);
    if (!admin.ok) return json(res, admin.status, { error: admin.error });

    try {
      await ensureBrandingImageBucket(supabase);

      if (req.method === "DELETE") {
        const { error: removeError } = await supabase.storage
          .from(BRANDING_IMAGES_BUCKET)
          .remove([BRANDING_IMAGE_OBJECT]);
        if (removeError) return json(res, 500, { error: removeError.message || "Delete failed" });

        const { error: saveError } = await supabase.rpc("api_admin_upsert_branding_settings", {
          p_token: admin.token,
          p_app_title: null,
          p_logo_url: "",
        });
        if (saveError) return json(res, 500, { error: saveError.message || "Save failed" });

        return json(res, 200, { data: { logo_url: null } });
      }

      const { bytes, mime } = parseImageDataUrl(body.image_data_url);
      const { error: uploadError } = await supabase.storage
        .from(BRANDING_IMAGES_BUCKET)
        .upload(BRANDING_IMAGE_OBJECT, bytes, {
          contentType: mime,
          upsert: true,
          cacheControl: "60",
        });
      if (uploadError) return json(res, 500, { error: uploadError.message || "Upload failed" });

      const nextLogoUrl = buildBrandingImageUrl(supabase, Date.now());
      const { error: saveError } = await supabase.rpc("api_admin_upsert_branding_settings", {
        p_token: admin.token,
        p_app_title: null,
        p_logo_url: nextLogoUrl,
      });
      if (saveError) return json(res, 500, { error: saveError.message || "Save failed" });

      return json(res, 200, { data: { logo_url: nextLogoUrl } });
    } catch (err) {
      return json(res, 400, { error: err?.message || "Invalid image payload" });
    }
  }

  if (route === "admin-storage") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const token = extractBearerToken(req);
    if (!token) return json(res, 401, { error: "Unauthorized" });
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) return json(res, 400, { error: "items are required" });

    for (const item of items) {
      const amount = Number(item.amount ?? 0);
      if (!item.product_id || !Number.isFinite(amount) || amount === 0) continue;
      if (amount < 0) return json(res, 400, { error: "Einlagerung muss groesser als 0 sein" });
      const { error } = await supabase.rpc("api_admin_add_storage", {
        p_token: token,
        p_product_id: item.product_id,
        p_amount: amount,
        p_purchase_price_cents: item.purchase_price_cents ?? null,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
    }
    return json(res, 200, { success: true });
  }

  if (route === "admin-product-lots") {
    const token = extractBearerToken(req);
    if (!token) return json(res, 401, { error: "Unauthorized" });

    if (req.method === "GET") {
      const productIdRaw = Array.isArray(req.query.product_id) ? req.query.product_id[0] : req.query.product_id;
      const remainingOnlyRaw = Array.isArray(req.query.remaining_only) ? req.query.remaining_only[0] : req.query.remaining_only;
      const lotStateRaw = Array.isArray(req.query.lot_state) ? req.query.lot_state[0] : req.query.lot_state;
      const lotState = lotStateRaw
        ? String(lotStateRaw).trim().toLowerCase()
        : (remainingOnlyRaw === undefined || String(remainingOnlyRaw).toLowerCase() !== "false" ? "active" : "all");
      let { data, error } = await supabase.rpc("api_admin_list_purchase_lots", {
        p_token: token,
        p_product_id: productIdRaw ? String(productIdRaw) : null,
        p_lot_state: ["active", "closed", "all"].includes(lotState) ? lotState : "active",
      });
      if (error && String(error.message || "").includes("p_lot_state")) {
        const fallback = await supabase.rpc("api_admin_list_purchase_lots", {
          p_token: token,
          p_product_id: productIdRaw ? String(productIdRaw) : null,
          p_remaining_only: lotState !== "closed",
        });
        data = fallback.data;
        error = fallback.error;
      }
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 200, data ?? []);
    }

    if (req.method === "PATCH") {
      if (!body.id) return json(res, 400, { error: "Missing id" });
      const { data, error } = await supabase.rpc("api_admin_update_purchase_lot_cost", {
        p_token: token,
        p_lot_id: body.id,
        p_unit_cost_cents: body.unit_cost_cents ?? 0,
        p_note: body.note ?? null,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 200, data);
    }

    if (req.method === "DELETE") {
      if (!body.id) return json(res, 400, { error: "Missing id" });
      const { data, error } = await supabase.rpc("api_admin_cancel_purchase_lot_remaining", {
        p_token: token,
        p_lot_id: body.id,
        p_note: body.note ?? null,
      });
      if (error) return json(res, 403, { error: error.message || "Forbidden" });
      return json(res, 200, Array.isArray(data) ? data[0] ?? null : data);
    }
    return json(res, 405, { error: "Method not allowed" });
  }

  if (route === "admin-report-summary") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const token = extractBearerToken(req);
    if (!token) return json(res, 401, { error: "Unauthorized" });

    const start = body?.start;
    const end = body?.end;
    if (!start || !end) return json(res, 400, { error: "start and end are required" });

    try {
      const { rows, truncated } = await readRevenueRowsPaginated(supabase, token, start, end, {
        pageSize: body?.page_size ?? 1000,
        maxPages: body?.max_pages ?? 200,
      });
      const payload = buildRevenueReportPayload(rows, {
        start,
        end,
        filters: body?.filters ?? {},
        heatAggregationMode: body?.heat_aggregation_mode ?? "trimmed_mean",
        recentEventsLimit: body?.recent_events_limit ?? 100,
      });
      return json(res, 200, { ...payload, truncated });
    } catch (error) {
      return json(res, 500, {
        error: error instanceof Error ? error.message : "Report summary failed",
      });
    }
  }

  if (route === "admin-rpc") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const v = await verifyAdminSession(req);
    if (!v.ok) return json(res, v.status, { error: v.error });
    const spec = ADMIN_RPC_ACTIONS[body.action];
    if (!spec) return json(res, 400, { error: "Unknown action" });
    const { data, error } = await supabase.rpc(spec.fn, spec.args(v.token, body.payload || {}));
    if (error) return json(res, 400, { error: error.message || "Anfrage fehlgeschlagen" });
    return json(res, 200, { data: data ?? null });
  }

  if (route === "catalog-products") {
    if (req.method !== "GET") return json(res, 405, { error: "Method not allowed" });
    setCacheHeaders(res, "public, s-maxage=300, stale-while-revalidate=3600");
    const { data, error } = await supabase
      .from("products")
      .select("id,name,price,guest_price,category,active,inventoried,revenue_neutral,mhd_sale_enabled,package_size,last_purchase_price_cents,product_image_data_url,product_image_path,product_image_version")
      .eq("active", true)
      .order("name", { ascending: true });
    if (error) return json(res, 500, { error: error.message || "Query failed" });
    const hydratedRows = await migrateLegacyProductImages(supabase, data ?? []);
    const rows = hydratedRows.map((p) => ({
      id: p.id,
      name: p.name,
      price: p.price,
      guest_price: p.guest_price,
      category: p.category,
      active: p.active,
      inventoried: p.inventoried,
      revenue_neutral: Boolean(p.revenue_neutral),
      mhd_sale_enabled: p.mhd_sale_enabled,
      package_size: p.package_size,
      last_purchase_price_cents: p.last_purchase_price_cents,
      image_url: buildProductImageUrl(supabase, p),
    }));
    return json(res, 200, rows);
  }

  if (route === "device-login") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const key = String(body.key ?? "").trim();
    if (!key) return json(res, 400, { error: "Missing key" });
    const { data, error } = await supabase.rpc("app_login_device_key", {
      p_device_key: key,
      p_ttl_days: 180,
    });
    if (error || !Array.isArray(data) || !data[0]?.token) {
      return json(res, 401, {
        error: "Unauthorized",
        details: error?.message ?? null,
        code: error?.code ?? null,
      });
    }
    return json(res, 200, {
      token: data[0].token,
      device_name: data[0].device_name,
      device_id: data[0].device_id,
    });
  }

  if (route === "device-pair") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const pairCode = String(body.pair_code ?? "").trim();
    if (!pairCode) return json(res, 400, { error: "Missing pair_code" });
    const { data, error } = await supabase.rpc("app_login_device_pair_code", {
      p_pair_code: pairCode,
      p_ttl_days: 180,
    });
    if (error || !Array.isArray(data) || !data[0]?.token) {
      return json(res, 401, {
        error: "Unauthorized",
        details: error?.message ?? null,
        code: error?.code ?? null,
      });
    }
    return json(res, 200, {
      token: data[0].token,
      device_name: data[0].device_name,
      device_id: data[0].device_id,
    });
  }

  if (route === "ping") {
    setCacheHeaders(res, "no-store, max-age=0");
    return json(res, 200, { ok: true });
  }

  if (route === "branding") {
    if (req.method !== "GET") return json(res, 405, { error: "Method not allowed" });
    setCacheHeaders(res, "public, s-maxage=3600, stale-while-revalidate=86400");
    const { data, error } = await supabase.rpc("public_get_branding_settings");
    if (error) return json(res, 500, { error: error.message || "RPC failed" });
    const row = Array.isArray(data) ? data[0] : data;
    return json(res, 200, {
      data: {
        app_title: row?.app_title ?? "ClubCashBuddy",
        logo_url: row?.logo_url ?? null,
      },
    });
  }

  const v = await verifyDevice(req);
  if (!v.ok) return json(res, v.status, { error: v.error });

  if (route === "device-sync-error") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const row = normalizeSyncFailurePayload(body, v.deviceId);
    const { data, error } = await supabase
      .from("device_sync_errors")
      .insert(row)
      .select("id")
      .single();
    if (error) return json(res, 500, { error: error.message || "Sync error log failed" });
    return json(res, 200, { success: true, id: data?.id ?? null });
  }

  if (route === "device-sync-control") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const action = String(body?.action ?? "").trim();

    if (action === "report_status") {
      try {
        await upsertDeviceSyncStatus(supabase, v.deviceId, body);
        await insertSyncPerformanceSample(supabase, v.deviceId, body).catch((sampleError) => {
          console.warn("[device-sync-control] Sync performance sample not stored", sampleError);
        });
        return json(res, 200, { success: true });
      } catch (error) {
        return json(res, 500, {
          error: error instanceof Error ? error.message : "Queue status update failed",
        });
      }
    }

    if (action === "poll") {
      try {
        await upsertDeviceSyncStatus(supabase, v.deviceId, body);

        const staleDeleteClaimedBefore = new Date(Date.now() - 60_000).toISOString();
        const staleSyncClaimedBefore = new Date(Date.now() - 10 * 60_000).toISOString();
        const { error: staleDeleteError } = await supabase
          .from("device_commands")
          .update({ status: "pending", claimed_at: null })
          .eq("device_id", v.deviceId)
          .eq("command", "delete_queue_entry")
          .eq("status", "claimed")
          .lt("claimed_at", staleDeleteClaimedBefore);
        if (staleDeleteError) throw staleDeleteError;

        const { error: staleSyncError } = await supabase
          .from("device_commands")
          .update({ status: "pending", claimed_at: null })
          .eq("device_id", v.deviceId)
          .eq("command", "sync_now")
          .eq("status", "claimed")
          .lt("claimed_at", staleSyncClaimedBefore);
        if (staleSyncError) throw staleSyncError;

        const { data: pendingRows, error: pendingError } = await supabase
          .from("device_commands")
          .select("id,command,payload,requested_at")
          .eq("device_id", v.deviceId)
          .eq("status", "pending")
          .order("requested_at", { ascending: true })
          .limit(5);
        if (pendingError) throw pendingError;

        let commands = Array.isArray(pendingRows) ? pendingRows : [];
        const ids = commands.map((row) => row.id).filter(Boolean);
        if (ids.length) {
          const nowIso = new Date().toISOString();
          const { data: claimedRows, error: claimError } = await supabase
            .from("device_commands")
            .update({ status: "claimed", claimed_at: nowIso })
            .in("id", ids)
            .eq("device_id", v.deviceId)
            .eq("status", "pending")
            .select("id,command,payload,requested_at");
          if (claimError) throw claimError;

          commands = Array.isArray(claimedRows) ? claimedRows : [];
          if (commands.length) {
            await upsertDeviceSyncStatus(supabase, v.deviceId, body, {
              last_sync_started_at: nowIso,
              last_error: null,
            });
          }
        }

        return json(res, 200, { success: true, commands });
      } catch (error) {
        return json(res, 500, {
          error: error instanceof Error ? error.message : "Command poll failed",
        });
      }
    }

    if (action === "complete") {
      const commandId = normalizeUuid(body?.command_id);
      if (!commandId) return json(res, 400, { error: "command_id is required" });

      try {
        const { data: command, error: commandError } = await supabase
          .from("device_commands")
          .select("id,device_id,command")
          .eq("id", commandId)
          .eq("device_id", v.deviceId)
          .maybeSingle();
        if (commandError) throw commandError;
        if (!command) return json(res, 404, { error: "Command not found" });

        const success = body?.success !== false;
        const nowIso = new Date().toISOString();
        const processedCount = Math.max(0, Math.floor(Number(body?.processed_count ?? 0)) || 0);
        const releasedFailedCount = Math.max(0, Math.floor(Number(body?.released_failed_count ?? 0)) || 0);
        const deletedQueueId = Math.max(0, Math.floor(Number(body?.deleted_queue_id ?? 0)) || 0);
        const queueEntryDeleted = body?.queue_entry_deleted === true;
        const queueEntryAlreadyMissing = body?.queue_entry_already_missing === true;
        const errorText = success ? null : compactText(body?.error, 4000) || "Command failed";
        const syncMetrics = normalizeSyncMetrics(body);
        const result = {
          success,
          processed_count: processedCount,
          released_failed_count: releasedFailedCount,
          deleted_queue_id: deletedQueueId || null,
          queue_entry_deleted: queueEntryDeleted,
          queue_entry_already_missing: queueEntryAlreadyMissing,
          queue_status: normalizeQueueStatus(body),
          sync_metrics: syncMetrics,
        };

        const { error: updateError } = await supabase
          .from("device_commands")
          .update({
            status: success ? "done" : "failed",
            completed_at: nowIso,
            result,
            error: errorText,
          })
          .eq("id", command.id)
          .eq("device_id", v.deviceId);
        if (updateError) throw updateError;

        await upsertDeviceSyncStatus(supabase, v.deviceId, body, {
          last_sync_finished_at: nowIso,
          last_sync_processed_count: processedCount,
          last_sync_success_count: syncMetrics.last_sync_success_count ?? processedCount,
          last_sync_error_message: errorText,
          last_error: errorText,
        });

        return json(res, 200, { success: true });
      } catch (error) {
        return json(res, 500, {
          error: error instanceof Error ? error.message : "Command completion failed",
        });
      }
    }

    return json(res, 400, { error: "Unknown action" });
  }

  if (route === "member-pin-status") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const memberId = body.member_id;
    if (!memberId) return json(res, 400, { error: "member_id is required" });
    const { data, error } = await supabase
      .from("member_pins")
      .select("pin_plain")
      .eq("member_id", memberId)
      .maybeSingle();
    if (error) return json(res, 500, { error: error.message || "Query failed" });
    return json(res, 200, { has_pin: String(data?.pin_plain ?? "").trim().length > 0 });
  }

  if (route === "member-pin-verify") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const memberId = body.member_id;
    const pin = normalizePin(body.pin);
    if (!memberId) return json(res, 400, { error: "member_id is required" });
    if (pin.length !== 4) return json(res, 400, { error: "pin must be 4 chars" });
    const { data, error } = await supabase
      .from("member_pins")
      .select("pin_plain")
      .eq("member_id", memberId)
      .maybeSingle();
    if (error) return json(res, 500, { error: error.message || "Query failed" });
    const stored = normalizePin(data?.pin_plain);
    if (!stored) return json(res, 200, { required: false, ok: true });
    return json(res, 200, { required: true, ok: stored === pin });
  }

  if (route === "get-members") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const { data, error } = await supabase.rpc("get_members_with_last_booking");
    if (error) return json(res, 500, { error: error.message || "RPC failed" });
    const rows = Array.isArray(data) ? data : [];
    const pinMap = await loadMemberPinMap(supabase, rows.map((m) => m.id));
    const costOnlyIds = await loadCostPriceOnlyMemberIds(supabase);
    const formatted = rows.map((m) => {
      const last = m.is_guest ? `Gast: ${m.lastname ?? ""}` : m.lastname ?? "";
      return {
        id: m.id,
        name: [last, m.firstname].filter(Boolean).join(", "),
        active: Boolean(m.active),
        is_guest: Boolean(m.is_guest),
        cost_price_only: costOnlyIds.has(m.id),
        settled: Boolean(m.settled),
        last_booking_at: m.last_booking_at ?? null,
        has_pin: Boolean(pinMap.get(m.id)),
      };
    });
    return json(res, 200, formatted);
  }

  if (route === "terminal-snapshot") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    let members = [];
    let products = [];
    let memberActivity = [];
    let bookedTodayMemberIds = [];
    let memberCatalogVersion = null;
    let productCatalogVersion = null;

    const { data: versionRows, error: versionError } = await supabase.rpc("get_terminal_catalog_versions");
    if (!versionError && Array.isArray(versionRows) && versionRows[0]) {
      memberCatalogVersion = versionRows[0].member_catalog_version ?? null;
      productCatalogVersion = versionRows[0].product_catalog_version ?? null;
    }

    const includeMembers =
      !memberCatalogVersion ||
      String(body.member_catalog_version ?? "") !== String(memberCatalogVersion);
    const includeProducts =
      !productCatalogVersion ||
      String(body.product_catalog_version ?? "") !== String(productCatalogVersion);

    if (includeMembers) {
      const { data, error } = await supabase.rpc("get_terminal_snapshot_berlin");
      if (!error && Array.isArray(data)) {
        const pinMap = await loadMemberPinMap(supabase, data.map((m) => m.id));
        const costOnlyIds = await loadCostPriceOnlyMemberIds(supabase);
        members = data.map((m) => {
          const last = m.is_guest ? `Gast: ${m.lastname ?? ""}` : m.lastname ?? "";
          return {
            id: m.id,
            name: [last, m.firstname].filter(Boolean).join(", "),
            active: Boolean(m.active),
            is_guest: Boolean(m.is_guest),
            cost_price_only: costOnlyIds.has(m.id),
            settled: Boolean(m.settled),
            last_booking_at: m.last_booking_at ?? null,
            has_booked_today: Boolean(m.has_booked_today),
            has_pin: Boolean(pinMap.get(m.id)),
          };
        });
        bookedTodayMemberIds = data.filter((m) => m.has_booked_today).map((m) => m.id);
      } else {
        const [membersRes, bookedRes] = await Promise.all([
          supabase.rpc("get_members_with_last_booking"),
          supabase.rpc("get_booked_today_berlin"),
        ]);
        if (membersRes.error) return json(res, 400, { error: membersRes.error.message || "RPC failed" });
        if (bookedRes.error) return json(res, 400, { error: bookedRes.error.message || "RPC failed" });
        bookedTodayMemberIds = Array.isArray(bookedRes.data) ? bookedRes.data.map((r) => r.member_id) : [];
        const bookedSet = new Set(bookedTodayMemberIds);
        const rows = Array.isArray(membersRes.data) ? membersRes.data : [];
        const pinMap = await loadMemberPinMap(supabase, rows.map((m) => m.id));
        const costOnlyIds = await loadCostPriceOnlyMemberIds(supabase);
        members = rows.map((m) => {
          const last = m.is_guest ? `Gast: ${m.lastname ?? ""}` : m.lastname ?? "";
          return {
            id: m.id,
            name: [last, m.firstname].filter(Boolean).join(", "),
            active: Boolean(m.active),
            is_guest: Boolean(m.is_guest),
            cost_price_only: costOnlyIds.has(m.id),
            settled: Boolean(m.settled),
            last_booking_at: m.last_booking_at ?? null,
            has_booked_today: bookedSet.has(m.id),
            has_pin: Boolean(pinMap.get(m.id)),
          };
        });
      }
    } else {
      const { data: activityRows, error: activityError } = await supabase.rpc("get_terminal_member_activity_berlin");
      if (activityError) {
        const { data: bookedRows, error: bookedError } = await supabase.rpc("get_booked_today_berlin");
        if (bookedError) return json(res, 400, { error: bookedError.message || "RPC failed" });
        bookedTodayMemberIds = Array.isArray(bookedRows) ? bookedRows.map((r) => r.member_id) : [];
      } else {
        memberActivity = Array.isArray(activityRows) ? activityRows : [];
        bookedTodayMemberIds = memberActivity
          .filter((row) => row.has_booked_today)
          .map((row) => row.id);
      }
    }

    if (includeProducts) {
      const { data: productRows, error: productError } = await supabase
        .from("products")
        .select("id,name,price,guest_price,category,active,inventoried,mhd_sale_enabled,package_size,last_purchase_price_cents,product_image_data_url,product_image_path,product_image_version")
        .eq("active", true)
        .order("name", { ascending: true });
      if (productError) return json(res, 500, { error: productError.message || "Product query failed" });
      const hydratedProductRows = await migrateLegacyProductImages(supabase, productRows ?? []);
      products = hydratedProductRows.map((p) => ({
        id: p.id,
        name: p.name,
        price: p.price,
        guest_price: p.guest_price,
        category: p.category,
        active: p.active,
        inventoried: p.inventoried,
        mhd_sale_enabled: p.mhd_sale_enabled,
        package_size: p.package_size,
        last_purchase_price_cents: p.last_purchase_price_cents,
        image_url: buildProductImageUrl(supabase, p),
      }));
    }

    return json(res, 200, {
      success: true,
      members: includeMembers ? members : null,
      member_activity: includeMembers ? null : memberActivity,
      products: includeProducts ? products : null,
      booked_today_member_ids: bookedTodayMemberIds,
      member_catalog_version: memberCatalogVersion,
      product_catalog_version: productCatalogVersion,
    });
  }

  if (route === "get-member-bookings") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    if (!body.member_id) return json(res, 400, { error: "Missing member_id" });
    const { data, error } = await supabase.rpc("get_member_bookings_grouped", {
      p_member_id: body.member_id,
      p_start: body.start,
      p_end: body.end,
      p_exclude_settled: Boolean(body.exclude_settled),
    });
    if (error) return json(res, 400, { error: error.message || "RPC failed" });
    return json(res, 200, { success: true, data: data ?? [] });
  }

  if (route === "get-today-transactions") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    if (!body.member_id) return json(res, 400, { error: "Missing member_id" });
    const rawLimit = Number(body.limit ?? 200);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(1000, Math.floor(rawLimit)))
      : 200;
    let { data, error } = await supabase.rpc("get_today_transactions_berlin", {
      p_member: body.member_id,
      p_limit: limit,
    });
    if (error && String(error.message || "").toLowerCase().includes("p_limit")) {
      const fallback = await supabase.rpc("get_today_transactions_berlin", {
        p_member: body.member_id,
      });
      data = fallback.data;
      error = fallback.error;
    }
    if (error) return json(res, 400, { error: error.message || "RPC failed" });
    return json(res, 200, { success: true, data: data ?? [] });
  }

  if (route === "get-booked-today-members") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const { data, error } = await supabase.rpc("get_booked_today_berlin");
    if (error) return json(res, 400, { error: error.message || "RPC failed" });
    const ids = Array.isArray(data) ? data.map((r) => r.member_id) : [];
    return json(res, 200, { success: true, member_ids: ids });
  }

  if (route === "book-transaction") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const { data, error } = await supabase.rpc("book_transaction", {
      member_id: body.member_id ?? null,
      product_id: body.product_id ?? null,
      free_amount: body.free_amount ?? null,
      p_note: body.p_note ?? null,
      client_tx_id_param: body.client_tx_id_param ?? null,
      p_transaction_type: body.p_transaction_type ?? null,
      p_sale_kind: body.p_sale_kind ?? body.sale_kind ?? "regular",
    });
    if (error) return json(res, 400, { error: error.message || "Booking failed" });
    const traceError = await stampBookingDeviceTrace(supabase, data, v.deviceId);
    if (traceError) return json(res, 500, { error: traceError.message || "Trace update failed" });
    return json(res, 200, { success: true, data });
  }

  if (route === "book-transactions-batch") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) return json(res, 400, { error: "Missing items" });

    const maxItems = 100;
    const batch = items.slice(0, maxItems);
    const results = [];

    const { data: batchRows, error: batchError } = await supabase.rpc("book_transactions_batch", {
      p_items: batch,
      p_device_id: v.deviceId ?? null,
    });
    if (!batchError) {
      return json(res, 200, { success: true, results: batchRows ?? [] });
    }
    console.warn("[book-transactions-batch] DB batch RPC fallback:", batchError.message || batchError);

    for (const item of batch) {
      const queueId = Number(item?.queue_id ?? 0);
      const clientTxId = item?.client_tx_id_param ?? null;
      try {
        const { data, error } = await supabase.rpc("book_transaction", {
          member_id: item?.member_id ?? null,
          product_id: item?.product_id ?? null,
          free_amount: item?.free_amount ?? null,
          p_note: item?.p_note ?? null,
          client_tx_id_param: clientTxId,
          p_transaction_type: item?.p_transaction_type ?? null,
          p_sale_kind: item?.p_sale_kind ?? item?.sale_kind ?? "regular",
        });
        if (error) {
          results.push({
            queue_id: Number.isFinite(queueId) && queueId > 0 ? queueId : null,
            client_tx_id_param: clientTxId,
            success: false,
            error: error.message || "Booking failed",
          });
          continue;
        }
        const traceError = await stampBookingDeviceTrace(supabase, data, v.deviceId);
        if (traceError) {
          results.push({
            queue_id: Number.isFinite(queueId) && queueId > 0 ? queueId : null,
            client_tx_id_param: clientTxId,
            success: false,
            error: traceError.message || "Trace update failed",
          });
          continue;
        }
        results.push({
          queue_id: Number.isFinite(queueId) && queueId > 0 ? queueId : null,
          client_tx_id_param: clientTxId,
          success: true,
          data: data ?? null,
        });
      } catch (err) {
        results.push({
          queue_id: Number.isFinite(queueId) && queueId > 0 ? queueId : null,
          client_tx_id_param: clientTxId,
          success: false,
          error: err instanceof Error ? err.message : "Booking failed",
        });
      }
    }

    return json(res, 200, { success: true, results });
  }

  if (route === "cancel-transaction") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const cancelParams = {
      cancel_tx_id: body.cancel_tx_id ?? null,
      member_id: body.member_id ?? null,
      product_id: body.product_id ?? null,
      note: body.note ?? null,
      p_device_id: v.deviceId ?? null,
      p_client_cancel_id: compactText(body.client_tx_id, 120) || null,
    };
    let { data, error } = await supabase.rpc("cancel_transaction", cancelParams);
    if (error && error.code === "PGRST202") {
      // DB noch ohne Idempotenz-Parameter (Migration nicht angewendet): Fallback.
      const { p_client_cancel_id: _ignored, ...legacyParams } = cancelParams;
      ({ data, error } = await supabase.rpc("cancel_transaction", legacyParams));
    }
    if (error) return json(res, 400, { error: error.message || "Cancellation failed" });
    return json(res, 200, { success: true, cancelled: data ?? body.cancel_tx_id ?? null });
  }

  if (route === "device-add-guest") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const firstname = String(body.firstname ?? "").trim();
    const lastname = String(body.lastname ?? "").trim();
    if (!firstname && !lastname) return json(res, 400, { error: "Missing guest name" });
    const costPriceOnly = body.cost_price_only === true;
    if (costPriceOnly) {
      // Nur Admins duerfen Gaeste anlegen, die ausschliesslich den Einkaufspreis zahlen.
      const admin = await verifyAdminToken(body.admin_token);
      if (!admin.ok) return json(res, 403, { error: "Admin-Rechte erforderlich" });
    }
    const { data, error } = await supabase
      .from("members")
      .insert({ firstname, lastname, is_guest: true, active: true, cost_price_only: costPriceOnly })
      .select()
      .single();
    if (error) return json(res, 500, { error: error.message || "Insert failed" });
    return json(res, 201, { success: true, data });
  }

  if (route === "device-inactive-guests") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const search = String(body.search ?? "").trim().toLowerCase();
    const { data, error } = await supabase
      .from("members")
      .select("id,firstname,lastname,settled,last_settled_at,created_at")
      .eq("is_guest", true)
      .eq("active", false)
      .order("lastname", { ascending: true })
      .order("firstname", { ascending: true })
      .limit(100);
    if (error) return json(res, 500, { error: error.message || "Query failed" });

    const rows = (Array.isArray(data) ? data : [])
      .filter((m) => {
        if (!search) return true;
        const haystack = `${m.firstname ?? ""} ${m.lastname ?? ""}`.toLowerCase();
        return haystack.includes(search);
      })
      .slice(0, 25)
      .map((m) => {
        const firstname = String(m.firstname ?? "").trim();
        const lastname = String(m.lastname ?? "").trim();
        const name = [lastname ? `Gast: ${lastname}` : "Gast", firstname]
          .filter(Boolean)
          .join(", ");
        return {
          id: m.id,
          firstname,
          lastname,
          name,
          settled: Boolean(m.settled),
          last_settled_at: m.last_settled_at ?? null,
          created_at: m.created_at ?? null,
        };
      });

    return json(res, 200, { success: true, data: rows });
  }

  if (route === "device-reactivate-guest") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    if (!body.member_id) return json(res, 400, { error: "Missing member_id" });
    const { data, error } = await supabase
      .from("members")
      .update({ active: true, settled: false })
      .eq("id", body.member_id)
      .eq("is_guest", true)
      .eq("active", false)
      .select()
      .maybeSingle();
    if (error) return json(res, 500, { error: error.message || "Update failed" });
    if (!data) return json(res, 404, { error: "Guest not found" });
    return json(res, 200, { success: true, data });
  }

  if (route === "device-settle-guest") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    if (!body.member_id) return json(res, 400, { error: "Missing member_id" });

    const { data: member, error: memberLookupError } = await supabase
      .from("members")
      .select("id,is_guest")
      .eq("id", body.member_id)
      .maybeSingle();
    if (memberLookupError) return json(res, 500, { error: memberLookupError.message || "Member lookup failed" });
    if (!member || !member.is_guest) return json(res, 404, { error: "Guest not found" });

    let complimentaryResult = { count: 0, adjustedCents: 0 };
    if (body.complimentary_products === true) {
      try {
        complimentaryResult = await markComplimentaryProductTransactions(supabase, body.member_id);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Complimentary update failed";
        return json(res, 500, { error: message });
      }
    }

    const settledAt = new Date().toISOString();
    const { error: transactionError } = await supabase
      .from("transactions")
      .update({ settled_at: settledAt })
      .eq("member_id", body.member_id)
      .is("settled_at", null);
    if (transactionError) return json(res, 500, { error: transactionError.message || "Transaction update failed" });

    const { error } = await supabase
      .from("members")
      .update({ settled: true, active: false, last_settled_at: settledAt })
      .eq("id", body.member_id)
      .eq("is_guest", true);
    if (error) return json(res, 500, { error: error.message || "Update failed" });
    return json(res, 200, { success: true, complimentary: complimentaryResult });
  }

  if (route === "device-settle-guest-partial") {
    if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const memberId = body.member_id;
    const transactionIds = Array.isArray(body.transaction_ids) ? body.transaction_ids : [];
    if (!memberId || !transactionIds.length) return json(res, 400, { error: "Missing parameters" });

    let complimentaryResult = { count: 0, adjustedCents: 0 };
    if (body.complimentary_products === true) {
      try {
        complimentaryResult = await markComplimentaryProductTransactions(supabase, memberId, transactionIds);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Complimentary update failed";
        return json(res, 500, { error: message });
      }
    }

    const { error } = await supabase
      .from("transactions")
      .update({ settled_at: new Date().toISOString() })
      .in("id", transactionIds)
      .eq("member_id", memberId);
    if (error) return json(res, 500, { error: error.message || "Update failed" });

    const { count, error: countError } = await supabase
      .from("transactions")
      .select("id", { count: "exact", head: true })
      .eq("member_id", memberId)
      .is("settled_at", null);
    if (countError) return json(res, 500, { error: countError.message || "Count failed" });

    return json(res, 200, {
      success: true,
      remaining_open_transactions: count ?? 0,
      complimentary: complimentaryResult,
    });
  }

  return json(res, 404, { error: "Unknown route" });
}

export default async function handler(req, res) {
  const raw = req.query.route;
  const route = Array.isArray(raw) ? raw[0] : raw;
  if (!route) return json(res, 400, { error: "Missing route" });

  try {
    return await handleRoute(route, req, res);
  } catch (err) {
    console.error("[api/app]", route, err);
    return json(res, 500, { error: "Internal Server Error" });
  }
}
