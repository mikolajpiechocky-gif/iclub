// Warstwa danych: podpis umowy kodem e-mail (forma dokumentowa). Cała mechanika bezpieczeństwa
// (token, kod, rate-limit, dowód) w jednym miejscu. Dostęp przez service_role — autoryzację
// pilnują handlery: wewnętrzne (owner z sesji), publiczne (token + kod).
import { createAdminClient, isServiceRoleConfigured } from "@/lib/supabase/admin";
import { sendPushToOwners } from "@/lib/integrations/push";
import { listOwnerUserIds } from "@/lib/data/push";
import { createNotification } from "@/lib/data/notifications";
import { sendEmail, isEmailConfigured } from "@/lib/integrations/email";
import { emailShell } from "@/lib/integrations/email/template";
import { getJob } from "@/lib/data/jobs";
import { getCustomer } from "@/lib/data/customers";
import { listReservationAddons } from "@/lib/data/resources";
import { settlementBreakdown } from "@/lib/domain/billing";
import { CONTRACT_COMPANY } from "@/lib/domain/esign-contract-template";
import { suggestedDeposit } from "@/lib/domain/order-pricing";
import { expandPackageContents } from "@/lib/domain/package-contents";
import { materializeReservationFromContract, resolveInquiryComposition, effectiveConfig } from "@/lib/data/reservation-from-contract";
import {
  generateToken, generateCode, hashCode, verifyCode, sha256, buildEsignContractHtml,
  deliveryHourForPackage, ICLUB_BLIK, DEPOSIT_DUE_DEFAULT,
  CODE_TTL_MIN, CODE_MAX_ATTEMPTS, CODE_WINDOW_MIN, CODE_MAX_PER_WINDOW, TOKEN_TTL_DAYS,
} from "@/lib/domain/esign";

const numOrNull = (v: unknown): number | null => { if (v == null) return null; const n = Number(v); return Number.isFinite(n) ? n : null; };

const REGULAMIN_VERSION = process.env.REGULAMIN_VERSION || "2026-08";
const APP_BASE_URL = (process.env.APP_BASE_URL || "https://app.iclubevents.pl").replace(/\/$/, "");

const min = (n: number) => n * 60 * 1000;
const nowIso = () => new Date().toISOString();

export type EsignStatus = "draft" | "sent" | "signed" | "expired" | "cancelled";

export interface EsignRow {
  id: string; inquiry_id: string | null; reservation_id: string | null; job_id: string | null; order_no: string | null; status: EsignStatus;
  document_html: string | null; document_sha256: string | null; regulamin_version: string | null;
  signer_email: string | null; delivery_hour: string | null; deposit_due: string | null;
  amount_total: number | null; amount_deposit: number | null;
  access_token: string; token_expires_at: string | null;
  code_hash: string | null; code_expires_at: string | null; code_attempts: number;
  code_sent_at: string | null; code_send_count: number; code_window_start: string | null;
  signed_at: string | null; signer_ip: string | null; signer_user_agent: string | null;
  regulamin_accepted: boolean | null; mail_message_id: string | null;
}

// Wynik z kodem HTTP dla handlerów publicznych.
export interface OpResult { ok: boolean; error?: string; httpStatus?: number; signedAt?: string; }

// Nadpisania pól umowy (Szef może zmienić w rozwijanej sekcji panelu). Puste = domyślne z danych.
export interface EsignFieldOverrides {
  deliveryHour?: string | null;   // godzina montażu (domyślnie z pakietu)
  depositDue?: string | null;     // termin zadatku (domyślnie 24h)
  amountTotal?: number | null;    // wartość całkowita
  amountDeposit?: number | null;  // zadatek
  packagePrice?: number | null;   // §5 cena pakietu
  addonsTotal?: number | null;    // §5 suma dodatków
  transport?: number | null;      // §5 koszt dojazdu
  discount?: number | null;       // §5 rabat (od pakietu + dodatków, nie od transportu)
  eventDate?: string | null;      // data imprezy (YYYY-MM-DD)
  eventStartTime?: string | null; // godzina imprezy
  location?: string | null;       // miejsce
  tentName?: string | null;       // namiot (opis)
  packageName?: string | null;    // pakiet
  addonsNote?: string | null;     // dodatki (opis §3.2)
  customerName?: string | null;   // imię i nazwisko
  customerAddress?: string | null; // adres klienta (Zleceniodawca)
  customerEmail?: string | null;  // e-mail (adres podpisu)
  blik?: string | null;           // domyślnie ICLUB_BLIK
  orderNo?: string | null;
}

// ---- tworzenie umowy pod ZLECENIEM (wewnętrzne, owner) ----
export interface CreateEsignInput extends EsignFieldOverrides {
  jobId: string;
  preview?: boolean;   // true → tylko zwróć HTML do podglądu, nie zapisuj
}

export async function createEsignContract(input: CreateEsignInput, createdBy: string | null): Promise<{ ok: boolean; id?: string; token?: string; error?: string; html?: string }> {
  if (!isServiceRoleConfigured()) return { ok: false, error: "Brak konfiguracji serwera." };
  const job = await getJob(input.jobId);
  if (!job) return { ok: false, error: "Nie znaleziono zlecenia." };
  if (job.business_line !== "ICLUB") return { ok: false, error: "Umowa dotyczy zleceń iClub." };
  const r = job.reservation;
  const customer = r?.customer_id ? await getCustomer(r.customer_id) : null;
  const s = createAdminClient();

  // Katalog dodatków (nazwy + ceny) + aktualny skład pakietu — do §3.1 i rozbicia §5.
  const resAddons = await listReservationAddons();
  const addonPrice = new Map(resAddons.map((a) => [a.id, { name: a.name, price: Number(a.price ?? 0) }]));
  const addonNames = (r?.addon_ids ?? []).map((id) => addonPrice.get(id)?.name).filter((n): n is string => Boolean(n)).join(", ");
  const included: Record<string, number> = {};
  const packageItems: { name: string; qty: number }[] = [];
  if (r?.package_id) {
    const { data: pi } = await s.from("package_items").select("quantity, equipment_id, equipment:equipment(name)").eq("package_id", r.package_id);
    for (const it of (pi ?? []) as unknown as { quantity: number | null; equipment_id: string; equipment: { name: string | null } | null }[]) {
      const qn = Number(it.quantity ?? 0) || 0;
      included[it.equipment_id] = qn;
      if (it.equipment?.name) packageItems.push({ name: it.equipment.name, qty: qn });
    }
    // Brak rozpisanych pozycji → skład z opisu pakietu (kumulatywny), żeby §3.1 nie był ogólnikiem.
    if (!packageItems.length) {
      const { data: pkgs } = await s.from("packages").select("code, name, description").eq("active", true);
      const all = (pkgs ?? []) as { code: string | null; name: string | null; description: string | null }[];
      const self = all.find((x) => (x.name ?? "") === (r?.package?.name ?? "") || String(x.code ?? "").toUpperCase() === String(r?.package?.name ?? "").toUpperCase());
      if (self) for (const line of expandPackageContents(self, all)) packageItems.push({ name: line, qty: 1 });
    }
  }
  const bd = r ? settlementBreakdown(r, addonPrice, included) : null;

  const pkgName = input.packageName ?? r?.package?.name ?? null;
  const deliveryHour = input.deliveryHour ?? deliveryHourForPackage(pkgName);
  const amountTotal = input.amountTotal ?? numOrNull(r?.price) ?? (bd ? bd.total : null);
  const amountDeposit = input.amountDeposit ?? numOrNull(r?.deposit) ?? (bd ? bd.deposit : null);
  const depositDue = input.depositDue ?? DEPOSIT_DUE_DEFAULT;
  const blik = input.blik ?? ICLUB_BLIK;
  const signerEmail = input.customerEmail ?? customer?.email ?? null;
  const orderNo = input.orderNo || `IC-${new Date().getFullYear()}-${Math.abs(hashStr(String(job.id))) % 9000 + 1000}`;

  const html = buildEsignContractHtml({
    orderNo,
    customerName: input.customerName ?? customer?.name ?? r?.customer?.name ?? null,
    customerAddress: input.customerAddress ?? ([customer?.address, customer?.city].filter(Boolean).join(", ") || null),
    customerEmail: signerEmail,
    eventType: r?.event_type ?? null,
    eventDate: input.eventDate ?? r?.event_date ?? null,
    eventStartTime: input.eventStartTime ?? r?.event_start_time ?? null,
    location: input.location ?? r?.location ?? null,
    packageName: pkgName,
    tentName: input.tentName ?? r?.tent_main ?? r?.tent?.name ?? null,
    addonsNote: input.addonsNote ?? (addonNames || null),
    packageItems,
    packagePrice: input.packagePrice ?? bd?.packagePrice ?? null,
    addonsTotal: input.addonsTotal ?? bd?.addonsTotal ?? null,
    transport: input.transport ?? bd?.transport ?? null,
    discount: bd?.discount ?? null,
    amountTotal, amountDeposit, deliveryHour, depositDue, blik,
  });
  if (input.preview) return { ok: true, html };

  const { data, error } = await s.from("esign_contracts").insert({
    job_id: job.id,
    reservation_id: r?.id ?? null,
    inquiry_id: (r as { inquiry_id?: string | null } | null)?.inquiry_id ?? null,
    order_no: orderNo,
    status: "draft",
    document_html: html,          // migawka wstępna; zamrażamy przy /send
    signer_email: signerEmail,
    delivery_hour: deliveryHour,
    deposit_due: depositDue,
    amount_total: amountTotal,
    amount_deposit: amountDeposit,
    access_token: generateToken(),
    created_by: createdBy,
  }).select("id, access_token").single();
  if (error) return { ok: false, error: error.message };
  return { ok: true, id: (data as { id: string }).id, token: (data as { access_token: string }).access_token };
}

// ---- tworzenie umowy Z ZAPYTANIA (lead z konfiguratora; jeszcze bez zlecenia) ----
export interface CreateEsignFromInquiryInput extends EsignFieldOverrides {
  inquiryId: string;
  preview?: boolean;   // true → tylko zwróć HTML do podglądu, nie zapisuj
}

export async function createEsignFromInquiry(input: CreateEsignFromInquiryInput, createdBy: string | null): Promise<{ ok: boolean; id?: string; token?: string; error?: string; html?: string }> {
  if (!isServiceRoleConfigured()) return { ok: false, error: "Brak konfiguracji serwera." };
  const s = createAdminClient();
  const { data: inq } = await s.from("inquiries").select("*").eq("id", input.inquiryId).maybeSingle();
  if (!inq) return { ok: false, error: "Nie znaleziono zapytania." };
  const q = inq as Record<string, unknown>;
  const cfg = effectiveConfig(q);

  const pkg = (input.packageName ?? cfg?.package ?? (q.package_interest as string)) || null;
  const deliveryHour = input.deliveryHour ?? deliveryHourForPackage(pkg);
  const depositDue = input.depositDue ?? DEPOSIT_DUE_DEFAULT;
  const signerEmail = (input.customerEmail ?? (cfg?.contact?.email as string)) || (q.contact_email as string) || null;
  const orderNo = input.orderNo || `IC-${new Date().getFullYear()}-${Math.abs(hashStr(String(q.id))) % 9000 + 1000}`;

  // Skład pakietu do §3.1 (pakiet mapuje się po kodzie/nazwie — PREMIUM/VIP).
  const comp = await resolveInquiryComposition(s, cfg, cfg?.tentMain ?? null, cfg?.tentExtra ?? null);
  const transport = cfg?.selfPickup ? 0 : (Number(cfg?.estimate?.transport ?? 0) || 0);
  const round2 = (n: number) => Math.round(n * 100) / 100;

  // §5 rozbicie LICZONE ZE SKŁADNIKÓW (koniec z odwracaniem z zadatku — tamto gubiło dodatki i zaniżało
  // transport, gdy Szef ręcznie wpisał kwoty). Trzy pewne filary:
  //   • transport — z wyceny konfiguratora lub override (nigdy rabatowany),
  //   • pakiet — cena katalogowa dla wielkości namiotu,
  //   • wyposażenie — realna nadwyżka dodatków dopasowanych po kodzie/nazwie.
  const effTransport = input.transport ?? transport;
  let cenaPakietu = input.packagePrice ?? comp.packagePrice ?? 0;
  let addonsTotal = input.addonsTotal ?? comp.addonsTotal ?? 0;

  // Wartość całkowita = to, co klient zaakceptował w konfiguratorze (lub override Szefa) — to jest prawda.
  const amountTotal = input.amountTotal ?? cfg?.estimate?.value ?? (round2(cenaPakietu + addonsTotal + effTransport) || null);

  // Rabat UZGADNIA pozycje §5 z „Razem" i liczy się wyłącznie od pakietu + dodatków (transport nietykalny).
  // Gdy składniki sumują się wyżej niż wartość całkowita → różnica to rabat; gdy niżej (np. nie zmapowaliśmy
  // ogrzewania/krzeseł) → brakującą kwotę dokładamy do wyposażenia, by pozycje zawsze sumowały się do „Razem".
  let discount = input.discount ?? (cfg?.estimate?.discount ?? null);
  if (amountTotal != null) {
    const goods = round2(amountTotal - effTransport);          // część na pakiet + dodatki (po rabacie)
    if (!cenaPakietu) cenaPakietu = Math.max(0, round2(goods - addonsTotal)); // pakiet nieznany → bierze resztę
    const gross = round2(cenaPakietu + addonsTotal);           // pakiet + dodatki przed rabatem
    if (gross > goods) discount = round2(gross - goods);
    else if (gross < goods) { addonsTotal = round2(addonsTotal + (goods - gross)); if (!(discount && discount > 0)) discount = null; }
  }

  const amountDeposit = input.amountDeposit ?? cfg?.estimate?.deposit ?? suggestedDeposit(effTransport, addonsTotal);

  const tentLabelSrc = input.tentName ?? ([cfg?.tentMain, cfg?.tentExtra].filter(Boolean).join(" + ") || (q.tent_interest as string) || null);
  // §3.2 nazwy: WSZYSTKIE dodatki z konfiguracji (łącznie z ogrzewaniem), nie tylko dopasowane do magazynu.
  const addonsNote = input.addonsNote ?? ((cfg?.addons ?? []).map((a) => `${(a.qty ?? 1) > 1 ? `${a.qty} × ` : ""}${a.name ?? a.code ?? "dodatek"}`).filter(Boolean).join(", ")
    || (comp.addonNames.length ? comp.addonNames.join(", ") : ((q.addons_note as string) || null)));

  const html = buildEsignContractHtml({
    orderNo,
    customerName: (input.customerName ?? (cfg?.contact?.name as string)) || (q.contact_name as string) || null,
    customerAddress: input.customerAddress ?? null,
    customerEmail: signerEmail,
    eventType: (q.event_type as string) || null,
    eventDate: (input.eventDate ?? (cfg?.eventDate as string)) || (q.event_date as string) || null,
    eventStartTime: (input.eventStartTime ?? (cfg?.eventStartTime as string)) || null,
    location: (input.location ?? (cfg?.location as string)) || (q.location as string) || null,
    packageName: pkg,
    tentName: tentLabelSrc,
    addonsNote,
    packageItems: comp.packageItems,
    packagePrice: cenaPakietu,
    addonsTotal,
    transport: effTransport,
    discount,
    amountTotal,
    amountDeposit,
    deliveryHour, depositDue, blik: input.blik ?? ICLUB_BLIK,
  });
  if (input.preview) return { ok: true, html };

  const { data, error } = await s.from("esign_contracts").insert({
    inquiry_id: input.inquiryId,
    order_no: orderNo,
    status: "draft",
    document_html: html,
    signer_email: signerEmail,
    delivery_hour: deliveryHour,
    deposit_due: depositDue,
    amount_total: amountTotal,
    amount_deposit: amountDeposit,
    access_token: generateToken(),
    created_by: createdBy,
  }).select("id, access_token").single();
  if (error) return { ok: false, error: error.message };
  return { ok: true, id: (data as { id: string }).id, token: (data as { access_token: string }).access_token };
}

// Ostatnia umowa powiązana z danym zapytaniem (do panelu leada).
export async function getEsignByInquiry(inquiryId: string): Promise<EsignRow | null> {
  if (!isServiceRoleConfigured()) return null;
  const s = createAdminClient();
  const { data } = await s.from("esign_contracts").select("*").eq("inquiry_id", inquiryId).order("created_at", { ascending: false }).limit(1).maybeSingle();
  return (data as EsignRow) ?? null;
}

// Ostatnia umowa powiązana ze zleceniem (do panelu na rezerwacji).
export async function getEsignByJob(jobId: string): Promise<EsignRow | null> {
  if (!isServiceRoleConfigured()) return null;
  const s = createAdminClient();
  const { data } = await s.from("esign_contracts").select("*").eq("job_id", jobId).order("created_at", { ascending: false }).limit(1).maybeSingle();
  return (data as EsignRow) ?? null;
}

// ---- wysyłka umowy do podpisu (wewnętrzne, owner) ----
// Zamraża treść + sumę kontrolną, ustawia status sent + ważność tokenu, wysyła mail z linkiem (BEZ kodu).
export async function sendEsignContract(id: string): Promise<{ ok: boolean; error?: string; emailSkipped?: boolean; link?: string }> {
  if (!isServiceRoleConfigured()) return { ok: false, error: "Brak konfiguracji serwera." };
  const s = createAdminClient();
  const { data: row } = await s.from("esign_contracts").select("*").eq("id", id).maybeSingle();
  if (!row) return { ok: false, error: "Nie znaleziono umowy." };
  const c = row as EsignRow;
  if (c.status === "signed") return { ok: false, error: "Umowa już zawarta." };

  const html = c.document_html || "";
  const link = `${APP_BASE_URL}/umowa/${c.access_token}`;
  const { error } = await s.from("esign_contracts").update({
    status: "sent",
    document_html: html,
    document_sha256: sha256(html),         // zamrożona suma kontrolna
    regulamin_version: REGULAMIN_VERSION,
    token_expires_at: new Date(Date.now() + TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString(),
  }).eq("id", id);
  if (error) return { ok: false, error: error.message };

  let emailSkipped = false;
  if (c.signer_email) {
    const r = await sendEmail({
      to: c.signer_email,
      subject: `Twój termin jest wolny — działamy! 🎉 Umowa do podpisu${c.order_no ? ` (${c.order_no})` : ""}`,
      html: emailShell({
        preheader: "Termin wolny — przejrzyj i zatwierdź umowę.",
        heading: "Twój termin jest wolny — działamy! 🎉",
        intro: `Dzień dobry! Sprawdziliśmy kalendarz i Twój termin jest wolny${c.order_no ? ` (umowa nr ${c.order_no})` : ""}. Przygotowaliśmy umowę — kliknij poniżej, spokojnie ją przejrzyj i zatwierdź krótkim kodem (poprosisz o niego jednym kliknięciem na stronie).`,
        bodyHtml: `<p style="margin:0 0 4px;font:400 14px/1.6 Arial,sans-serif;color:#33353d">Gdy tylko zatwierdzisz umowę, wyślemy numer do wpłaty zadatku i blokujemy dla Ciebie ten dzień. Masz pytania? Po prostu odpisz na tę wiadomość — chętnie pomożemy.</p>`,
        cta: { label: "Przejrzyj i podpisz umowę", url: link },
        footerNote: `Link ważny ${TOKEN_TTL_DAYS} dni.`,
      }),
    });
    emailSkipped = Boolean(r.skipped);
    if (r.ok && r.messageId) await s.from("esign_contracts").update({ mail_message_id: r.messageId }).eq("id", id);
  } else {
    emailSkipped = true;
  }
  return { ok: true, emailSkipped, link };
}

// ---- publiczny odczyt umowy po tokenie ----
export async function getEsignByToken(token: string): Promise<EsignRow | null> {
  if (!isServiceRoleConfigured()) return null;
  const s = createAdminClient();
  const { data } = await s.from("esign_contracts").select("*").eq("access_token", token).maybeSingle();
  return (data as EsignRow) ?? null;
}

// ---- żądanie kodu (publiczne) ----
export async function requestEsignCode(token: string): Promise<OpResult> {
  if (!isServiceRoleConfigured()) return { ok: false, error: "server_unconfigured", httpStatus: 503 };
  const s = createAdminClient();
  const { data: row } = await s.from("esign_contracts").select("*").eq("access_token", token).maybeSingle();
  if (!row) return { ok: false, error: "not_found", httpStatus: 404 };
  const c = row as EsignRow;
  if (c.status === "signed") return { ok: false, error: "already_signed", httpStatus: 409 };
  if (c.status !== "sent") return { ok: false, error: "not_available", httpStatus: 409 };
  if (c.token_expires_at && c.token_expires_at < nowIso()) return { ok: false, error: "token_expired", httpStatus: 410 };

  // rate-limit: maks. CODE_MAX_PER_WINDOW żądań w oknie CODE_WINDOW_MIN (per token).
  const now = Date.now();
  let windowStart = c.code_window_start ? new Date(c.code_window_start).getTime() : 0;
  let count = c.code_send_count ?? 0;
  if (!windowStart || now - windowStart > min(CODE_WINDOW_MIN)) { windowStart = now; count = 0; }
  if (count >= CODE_MAX_PER_WINDOW) return { ok: false, error: "too_many_requests", httpStatus: 429 };

  if (!isEmailConfigured()) return { ok: false, error: "email_not_configured", httpStatus: 503 };

  const code = generateCode();
  const r = await sendEmail({
    to: c.signer_email || "",
    subject: `Kod do podpisu umowy iClub: ${code}`,
    html: emailShell({
      preheader: `Twój kod do podpisu: ${code}`,
      heading: "Twój kod do podpisu umowy",
      intro: "Wpisz poniższy jednorazowy kod na stronie umowy, aby ją podpisać:",
      bodyHtml: `<div style="text-align:center;margin:8px 0 4px"><span style="display:inline-block;padding:14px 22px;border:2px dashed #e11d74;border-radius:12px;font:800 30px/1 monospace;letter-spacing:8px;color:#14151b">${code}</span></div>`,
      footerNote: `Kod ważny ${CODE_TTL_MIN} minut. Jeśli to nie Ty prosiłeś o kod — zignoruj tę wiadomość.`,
    }),
  });
  if (!r.ok) return { ok: false, error: "email_send_failed", httpStatus: 502 };

  const { error } = await s.from("esign_contracts").update({
    code_hash: hashCode(code),
    code_expires_at: new Date(now + min(CODE_TTL_MIN)).toISOString(),
    code_attempts: 0,
    code_sent_at: new Date(now).toISOString(),
    code_send_count: count + 1,
    code_window_start: new Date(windowStart).toISOString(),
  }).eq("id", c.id);
  if (error) return { ok: false, error: "db_error", httpStatus: 500 };
  return { ok: true };
}

// ---- podpis = zawarcie umowy (publiczne) ----
export async function signEsignContract(
  token: string, code: string, regulaminAccepted: boolean, ip: string | null, userAgent: string | null,
): Promise<OpResult> {
  if (!isServiceRoleConfigured()) return { ok: false, error: "server_unconfigured", httpStatus: 503 };
  const s = createAdminClient();
  const { data: row } = await s.from("esign_contracts").select("*").eq("access_token", token).maybeSingle();
  if (!row) return { ok: false, error: "not_found", httpStatus: 404 };
  const c = row as EsignRow;

  if (c.status === "signed") return { ok: false, error: "already_signed", httpStatus: 409 };
  if (c.status !== "sent") return { ok: false, error: "not_available", httpStatus: 409 };
  if (c.token_expires_at && c.token_expires_at < nowIso()) return { ok: false, error: "token_expired", httpStatus: 410 };
  if (!regulaminAccepted) return { ok: false, error: "regulamin_required", httpStatus: 400 };
  if (!c.code_hash || !c.code_expires_at || c.code_expires_at < nowIso()) return { ok: false, error: "code_expired", httpStatus: 410 };

  // §bezpieczeństwo ATOMOWY licznik prób (inkrementacja+odczyt w jednej instrukcji SQL) — zamyka okno
  // na obejście limitu 5 prób przy równoległych żądaniach (brute-force 6-cyfrowego kodu).
  const { data: bumped, error: bumpErr } = await s.rpc("esign_bump_attempts", { p_id: c.id });
  const attempts = typeof bumped === "number" ? bumped : (c.code_attempts ?? 0) + 1;
  if (bumpErr) return { ok: false, error: "db_error", httpStatus: 500 };
  if (attempts > CODE_MAX_ATTEMPTS) return { ok: false, error: "too_many_attempts", httpStatus: 429 };

  if (!verifyCode(String(code || ""), c.code_hash)) {
    return { ok: false, error: "invalid_code", httpStatus: 401 };
  }

  const signedAt = nowIso();
  const { error } = await s.from("esign_contracts").update({
    status: "signed",
    signed_at: signedAt,
    signer_ip: ip,
    signer_user_agent: userAgent,
    regulamin_accepted: true,
    // po udanym użyciu kod unieważniony
    code_hash: null,
    code_expires_at: null,
  }).eq("id", c.id);
  if (error) return { ok: false, error: "db_error", httpStatus: 500 };

  // mail „umowa zawarta" (PDF = kolejny etap; na razie link do trwałego widoku + dane do przelewu)
  const link = `${APP_BASE_URL}/umowa/${c.access_token}`;
  const remaining = c.amount_total != null ? Math.max(0, c.amount_total - (c.amount_deposit ?? 0)) : null;
  if (c.signer_email) {
    await sendEmail({
      to: c.signer_email,
      subject: `Umowa zawarta — iClub${c.order_no ? ` ${c.order_no}` : ""}`,
      html: emailShell({
        preheader: "Dziękujemy — umowa zawarta. Dane do wpłaty zadatku w środku.",
        heading: "Umowa zawarta ✓ Dziękujemy!",
        intro: `Twoja umowa${c.order_no ? ` nr ${c.order_no}` : ""} została zawarta ${new Date(signedAt).toLocaleString("pl-PL")}. Aby potwierdzić rezerwację terminu, prosimy o wpłatę zadatku.`,
        bodyHtml: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 10px;border:1px solid #ececef;border-radius:12px">
            <tr><td style="padding:12px 16px;font:400 14px/1.5 Arial,sans-serif;color:#33353d">
              <div>Zadatek do zapłaty: <b style="color:#14151b">${c.amount_deposit != null ? c.amount_deposit + " zł" : "—"}</b>${c.deposit_due ? ` (termin: ${c.deposit_due})` : ""}</div>
              ${remaining != null ? `<div>Pozostało po imprezie: <b style="color:#14151b">${remaining} zł</b></div>` : ""}
              <div style="margin-top:6px">${[ICLUB_BLIK ? `BLIK: <b style="color:#14151b">${ICLUB_BLIK}</b>` : "", CONTRACT_COMPANY.bank ? `Przelew: <b style="color:#14151b">${CONTRACT_COMPANY.bank}</b>` : "Numer konta do przelewu prześlemy osobno."].filter(Boolean).join(" · ")}</div>
            </td></tr></table>`,
        cta: { label: "Podgląd zawartej umowy", url: link },
        footerNote: "Zespół iClub",
      }),
    }).catch(() => {});
  }
  sendPushToOwners({
    title: "Umowa zawarta",
    body: `${c.order_no ?? "Umowa"} — ${c.signer_email ?? "klient"} podpisał(a).`,
    url: "/inquiries",
    tag: "esign-signed",
  }).catch(() => {});

  // Zawarcie umowy zakłada/potwierdza rezerwację i wpis w kalendarzu (best-effort — nie wywraca podpisu).
  // KRYTYCZNE: jeśli rezerwacja się NIE założy, podpisana umowa nie może zniknąć w próżni — alarmujemy
  // Szefa (push + panel), żeby założył ją ręcznie i termin trafił do kalendarza.
  try {
    const mat = await materializeReservationFromContract({
      id: c.id, inquiry_id: c.inquiry_id, reservation_id: c.reservation_id,
      order_no: c.order_no, amount_total: c.amount_total, amount_deposit: c.amount_deposit,
    });
    if (!mat.created && !mat.confirmed) await alertContractNeedsManualReservation(c);
  } catch (e) {
    console.error("materializeReservationFromContract:", e);
    await alertContractNeedsManualReservation(c).catch(() => {});
  }

  return { ok: true, signedAt, httpStatus: 200 };
}

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) { h = (h << 5) - h + s.charCodeAt(i); h |= 0; }
  return h;
}

// Umowa podpisana, ale rezerwacja się nie założyła → głośny alarm do Szefa (push + panel powiadomień),
// z linkiem do zapytania, żeby mógł utworzyć rezerwację ręcznie. Lepsze niż ciche zgubienie terminu.
async function alertContractNeedsManualReservation(c: { id: string; inquiry_id: string | null; order_no: string | null }): Promise<void> {
  const title = "Umowa podpisana — załóż rezerwację ręcznie";
  const body = `${c.order_no ?? "Umowa"} zawarta, ale nie udało się automatycznie utworzyć rezerwacji. Wejdź w zapytanie i dodaj ją, by termin trafił do kalendarza.`;
  const url = c.inquiry_id ? `/inquiries/${c.inquiry_id}/edit` : "/inquiries";
  sendPushToOwners({ title, body, url, tag: `esign-noreservation-${c.id}` }).catch(() => {});
  try {
    const owners = await listOwnerUserIds();
    await Promise.all(owners.map((oid) => createNotification(oid, title, body, "ESIGN_NO_RESERVATION")));
  } catch { /* panel opcjonalny */ }
}
