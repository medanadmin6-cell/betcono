import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, settledAmount } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

const REFERENCE = /^[A-Za-z0-9_-]{1,64}$/;
const TOLERANCE_SECONDS = 300;

/**
 * X-AkwaPay-Signature is "t=<unix>,v1=<hex>", where v1 is the HMAC-SHA256 of
 * "<t>.<raw body>" keyed with the endpoint's whsec_ secret. An old timestamp,
 * a missing secret or a bad header is a rejection, never a credit.
 */
function signatureMatches(raw: Buffer, header: string | null): boolean {
  const secret = process.env.SHINOBIPAY_WEBHOOK_SECRET;
  if (!secret || !header) return false;

  let t = "";
  const given: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.trim().split("=");
    if (k === "t") t = v ?? "";
    if (k === "v1" && v) given.push(v.toLowerCase());
  }
  if (!/^\d{1,12}$/.test(t)) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) return false;

  const expected = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${t}.`), raw]))
    .digest();
  return given.some((v) => {
    if (!/^[0-9a-f]{64}$/.test(v)) return false;
    const sent = Buffer.from(v, "hex");
    return sent.length === expected.length && timingSafeEqual(sent, expected);
  });
}

/**
 * payment_intent.succeeded from ShinobiPay.
 *
 * The signed event says which deposit to look at. The credit still comes from
 * asking ShinobiPay for that intent with our own key, so what is credited is
 * the status and amount ShinobiPay holds, and a repeated or out-of-order
 * delivery changes nothing.
 */
export async function POST(req: Request) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ ok: false }, { status: 503 });

  const raw = Buffer.from(await req.arrayBuffer());
  if (!signatureMatches(raw, req.headers.get("x-akwapay-signature"))) {
    console.warn("[shinobipay] webhook rejected, bad signature");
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

  // Failures are picked up by the status poll; payouts are not handled here.
  if (String(event.type ?? "") !== "payment_intent.succeeded") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const data = (event.data && typeof event.data === "object" ? event.data : {}) as Record<string, unknown>;
  const reference = typeof data.reference === "string" ? data.reference.trim() : "";
  const intentId = typeof data.intent_id === "string" ? data.intent_id : "";
  if (!REFERENCE.test(reference)) return NextResponse.json({ ok: true, ignored: true });

  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status, metadata")
    .eq("reference", reference)
    .eq("provider", "shinobipay")
    .maybeSingle();

  if (!payment) return NextResponse.json({ ok: true, ignored: true });
  if (payment.status === "confirmed" || payment.status === "resolved") {
    return NextResponse.json({ ok: true });
  }
  if (payment.status !== "pending" && payment.status !== "failed") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  // The row normally already holds the intent id. If the start call lost its
  // reply, the signed event supplies it; the lookup still has to match our
  // reference before anything is credited.
  const meta = { ...((payment.metadata ?? {}) as Record<string, unknown>) };
  if (typeof meta.shinobipay_id !== "string" && intentId) meta.shinobipay_id = intentId;

  const outcome = await adapterFor("shinobipay")!.status(reference, meta);
  if (outcome.status !== "confirmed") {
    // Could not confirm it yet. A 5xx asks ShinobiPay to deliver this again.
    return NextResponse.json({ ok: false }, { status: 503 });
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
