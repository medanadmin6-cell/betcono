import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, settledAmount } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

const REFERENCE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The player's browser coming back from OpusTack's checkout, which adds
 * ?reference=… to the callback URL. /deposit does the polling and crediting.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const ref = (url.searchParams.get("reference") ?? url.searchParams.get("ref") ?? "").trim();
  const target = new URL("/deposit", url.origin);
  if (REFERENCE.test(ref)) target.searchParams.set("ref", ref);
  return NextResponse.redirect(target, 303);
}

/**
 * x-opustack-signature is the hex HMAC-SHA512 of the raw body, keyed with the
 * secret key. A missing key or a bad header is a rejection, never a credit.
 */
function signatureMatches(raw: Buffer, header: string | null): boolean {
  const secret = process.env.OPUSTACK_SECRET_KEY;
  if (!secret || !header) return false;
  const given = header.trim().toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(given)) return false;
  const expected = createHmac("sha512", secret).update(raw).digest();
  const sent = Buffer.from(given, "hex");
  return sent.length === expected.length && timingSafeEqual(sent, expected);
}

/**
 * charge.success from OpusTack.
 *
 * The signed event says which deposit to look at. The credit itself still
 * comes from OpusTack's verify endpoint, asked with our own key, so the amount
 * and status credited are the ones OpusTack holds for that reference.
 */
export async function POST(req: Request) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ ok: false }, { status: 503 });

  const raw = Buffer.from(await req.arrayBuffer());
  if (!signatureMatches(raw, req.headers.get("x-opustack-signature"))) {
    console.warn("[opustack] webhook rejected, bad signature");
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let event: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ ok: false }, { status: 400 });
    }
    event = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  // test.ping, charge.failed and refund.processed need no action here.
  if (String(event.event ?? "") !== "charge.success") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const data = (event.data && typeof event.data === "object" ? event.data : {}) as Record<string, unknown>;
  const reference = typeof data.reference === "string" ? data.reference.trim() : "";
  if (!REFERENCE.test(reference)) return NextResponse.json({ ok: true, ignored: true });

  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status")
    .eq("reference", reference)
    .eq("provider", "opustack")
    .maybeSingle();

  if (!payment) return NextResponse.json({ ok: true, ignored: true });
  if (payment.status === "confirmed" || payment.status === "resolved") {
    return NextResponse.json({ ok: true });
  }
  if (payment.status !== "pending" && payment.status !== "failed") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const outcome = await adapterFor("opustack")!.status(reference);
  if (outcome.status !== "confirmed") {
    // Not confirmed on their side yet. The deposit page and the reconcile sweep
    // will pick it up once it is.
    return NextResponse.json({ ok: true, ignored: true });
  }

  await applyDepositCredit({
    userId: payment.user_id,
    amount: settledAmount(outcome, Number(payment.amount), payment.currency),
    currency: payment.currency,
    reference,
    provider: payment.provider,
  });

  return NextResponse.json({ ok: true });
}
