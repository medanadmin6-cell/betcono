import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, settledAmount } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

/**
 * PotPay sends two things to the callback_url given at initialize: the
 * player's browser (GET) after paying, and a signed webhook (POST).
 */

/** The browser coming back from PotPay's page. /deposit does the polling. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const ref = (url.searchParams.get("ref") ?? url.searchParams.get("reference") ?? "").trim();
  const target = new URL("/deposit", url.origin);
  if (/^[A-Za-z0-9_-]{1,64}$/.test(ref)) target.searchParams.set("ref", ref);
  return NextResponse.redirect(target, 303);
}

/**
 * HMAC-SHA256 of the raw body keyed with the secret key. The docs do not say
 * whether the header is hex or base64, so either is accepted.
 */
function signatureMatches(raw: Buffer, header: string | null): boolean {
  const secret = process.env.POTPAY_SECRET_KEY;
  if (!secret || !header) return false;
  const given = header.trim().replace(/^sha256=/i, "");
  const mac = createHmac("sha256", secret).update(raw).digest();
  const same = (a: string, b: string) => {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  };
  return same(given.toLowerCase(), mac.toString("hex")) || same(given, mac.toString("base64"));
}

/**
 * payment.succeeded.
 *
 * The payload is only a nudge. Whatever it says, the credit comes from asking
 * PotPay's own verify endpoint about our reference with our secret key, so a
 * forged or replayed webhook can never credit a deposit that was not paid.
 */
export async function POST(req: Request) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ ok: false }, { status: 503 });

  const raw = Buffer.from(await req.arrayBuffer());
  const signed = signatureMatches(raw, req.headers.get("x-alphapay-signature"));
  if (!signed) console.warn("[potpay] webhook signature did not match; verifying with the API");

  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown> | null;
    if (parsed && typeof parsed === "object" && parsed.data && typeof parsed.data === "object") {
      data = parsed.data as Record<string, unknown>;
    }
  } catch {
    // An unreadable body can still carry the reference in the URL.
  }

  const fromUrl = new URL(req.url).searchParams.get("ref") ?? "";
  const reference = (typeof data.reference === "string" ? data.reference : fromUrl).trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(reference)) return NextResponse.json({ ok: true, ignored: true });

  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status, metadata")
    .eq("reference", reference)
    .eq("provider", "potpay")
    .maybeSingle();

  if (!payment) return NextResponse.json({ ok: true, ignored: true });
  if (payment.status === "confirmed" || payment.status === "resolved") {
    return NextResponse.json({ ok: true });
  }
  if (payment.status !== "pending" && payment.status !== "failed") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const outcome = await adapterFor("potpay")!.status(reference);
  if (outcome.status !== "confirmed") return NextResponse.json({ ok: true, ignored: true });

  await applyDepositCredit({
    userId: payment.user_id,
    amount: settledAmount(outcome, Number(payment.amount), payment.currency),
    currency: payment.currency,
    reference,
    provider: payment.provider,
  });

  return NextResponse.json({ ok: true });
}
