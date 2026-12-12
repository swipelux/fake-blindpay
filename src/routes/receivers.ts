import { Hono } from "hono";
import { genId } from "../ids";
import { readJsonObject } from "../request";
import {
  type BankAccount,
  type Receiver,
  storeReceiver,
  getReceiver,
  listReceivers,
  storeBankAccount,
  getBankAccounts,
  storeBlockchainWallet,
  getBlockchainWallets,
} from "../store";

const app = new Hono();

const ALLOWED_LIMITS = new Set(["10", "50", "100", "200", "500", "1000"]);

// GET /v1/instances/:instanceId/receivers — list receivers with optional filters and cursor pagination
app.get("/", (c) => {
  const instanceId = c.req.param("instanceId") ?? "inst_unknown";
  const q = c.req.query();

  let items = listReceivers(instanceId);

  if (q.status) items = items.filter((r) => r.kyc_status === q.status);
  if (q.country) items = items.filter((r) => r.country === q.country);
  if (q.receiver_id) items = items.filter((r) => r.id === q.receiver_id);
  if (q.full_name) {
    const needle = q.full_name.toLowerCase();
    items = items.filter(
      (r) => r.type === "individual" && [r.first_name, r.last_name].filter(Boolean).join(" ").toLowerCase().includes(needle),
    );
  }
  if (q.receiver_name) {
    const needle = q.receiver_name.toLowerCase();
    items = items.filter(
      (r) => r.type === "business" && (r.legal_name ?? r.business_name ?? "").toLowerCase().includes(needle),
    );
  }

  const rawLimit = q.limit ?? "50";
  const limit = ALLOWED_LIMITS.has(rawLimit) ? Number(rawLimit) : 50;

  let startIdx = 0;
  if (q.starting_after) {
    const i = items.findIndex((r) => r.id === q.starting_after);
    // Unknown cursor id: silently restart from 0. Mirrors BlindPay's lenient cursor handling.
    startIdx = i >= 0 ? i + 1 : 0;
  }

  const page = items.slice(startIdx, startIdx + limit);
  const hasMore = startIdx + limit < items.length;

  return c.json({
    data: page,
    pagination: {
      has_more: hasMore,
      next_page: hasMore && page.length > 0 ? page[page.length - 1].id : null,
      prev_page: null,
    },
  });
});

// --- Validation helpers ---

function requireFields(
  body: Record<string, unknown>,
  fields: string[],
): string | null {
  const missing = fields.filter(
    (f) => body[f] === undefined || body[f] === null || body[f] === "",
  );
  if (missing.length > 0) {
    return `Missing required fields: ${missing.join(", ")}`;
  }
  return null;
}

function validateEmail(email: unknown): boolean {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// POST /v1/instances/:instanceId/receivers — create receiver
app.post("/", async (c) => {
  const body = await readJsonObject(c);
  const isBusiness = !!body.business_name || !!body.legal_name;
  const required = isBusiness
    ? ["business_name", "email", "country"]
    : ["first_name", "last_name", "email"];
  const err = requireFields(body, required);
  if (err) {
    return c.json({ error: "validation_error", message: err }, 400);
  }
  if (!validateEmail(body.email)) {
    return c.json({ error: "validation_error", message: "Invalid email format" }, 400);
  }

  const now = new Date().toISOString();
  const receiver = {
    id: genId("receiver"),
    ...receiverDetails(body, isBusiness),
    email: body.email,
    country: body.country ?? "US",
    status: "active",
    kyc_status: "approved" as const,
    kyc_type: "standard" as const,
    instance_id: c.req.param("instanceId") ?? "inst_unknown",
    created_at: now,
    updated_at: now,
  };
  storeReceiver(receiver);
  return c.json(receiver);
});

function receiverDetails(body: Partial<Receiver>, isBusiness: boolean) {
  if (isBusiness) {
    return {
      type: "business" as const,
      business_name: body.business_name ?? body.legal_name,
      legal_name: body.legal_name ?? body.business_name,
      website: body.website ?? null,
      tax_id: body.tax_id ?? null,
      doing_business_as: body.doing_business_as ?? null,
    };
  }
  return {
    type: "individual" as const,
    first_name: body.first_name,
    last_name: body.last_name,
    date_of_birth: body.date_of_birth ?? null,
    phone: body.phone ?? null,
  };
}

// GET /v1/instances/:instanceId/receivers/:receiverId
app.get("/:receiverId", (c) => {
  const receiverId = c.req.param("receiverId");
  const receiver = getReceiver(receiverId);
  if (!receiver) {
    return c.json({ error: "not_found", message: `Receiver ${receiverId} not found` }, 404);
  }
  return c.json(receiver);
});

const bankAccountOptions: Record<string, readonly string[]> = {
  account_type: ["checking", "saving"],
  account_class: ["individual", "business"],
  recipient_relationship: [
    "first_party", "employee", "independent_contractor", "vendor_or_supplier",
    "subsidiary_or_affiliate", "merchant_or_partner", "customer", "landlord",
    "family", "other",
  ],
};

function validateBankAccount(body: Record<string, unknown>): string | null {
  const err = requireFields(body, ["type", "beneficiary_name", "routing_number", "account_number"]);
  if (err) return err;
  if (typeof body.type !== "string") return "type must be a string";
  if (!/^\d{9}$/.test(String(body.routing_number))) {
    return "routing_number must be exactly 9 digits";
  }

  for (const [field, options] of Object.entries(bankAccountOptions)) {
    const value = body[field];
    if (value && (typeof value !== "string" || !options.includes(value))) {
      return `${field} must be one of: ${options.join(", ")}`;
    }
  }
  return null;
}

function bankAddress(body: Partial<BankAccount>) {
  return {
    address_line_1: body.address_line_1 ?? "",
    address_line_2: body.address_line_2 ?? null,
    city: body.city ?? "",
    state_province_region: body.state_province_region ?? "",
    country: body.country ?? "US",
    postal_code: body.postal_code ?? "",
  };
}

// POST /v1/instances/:instanceId/receivers/:receiverId/bank-accounts
app.post("/:receiverId/bank-accounts", async (c) => {
  const body = await readJsonObject(c);
  const receiverId = c.req.param("receiverId");

  if (!getReceiver(receiverId)) {
    return c.json({ error: "not_found", message: `Receiver ${receiverId} not found` }, 404);
  }

  const err = validateBankAccount(body);
  if (err) {
    return c.json({ error: "validation_error", message: err }, 400);
  }

  const now = new Date().toISOString();
  const account = {
    id: genId("bankAccount"),
    type: body.type,
    name: body.name ?? `${body.beneficiary_name} - ${body.type.toUpperCase()}`,
    beneficiary_name: body.beneficiary_name,
    routing_number: body.routing_number,
    account_number: body.account_number,
    account_type: body.account_type ?? "checking",
    account_class: body.account_class ?? "individual",
    status: "active",
    recipient_relationship: body.recipient_relationship ?? "first_party",
    ...bankAddress(body),
    receiver_id: receiverId,
    created_at: now,
  };
  storeBankAccount(account);
  return c.json(account);
});

// GET /v1/instances/:instanceId/receivers/:receiverId/bank-accounts
app.get("/:receiverId/bank-accounts", (c) => {
  const receiverId = c.req.param("receiverId");
  if (!getReceiver(receiverId)) {
    return c.json({ error: "not_found", message: `Receiver ${receiverId} not found` }, 404);
  }
  return c.json(getBankAccounts(receiverId));
});

// GET /v1/instances/:instanceId/receivers/:receiverId/virtual-accounts
app.get("/:receiverId/virtual-accounts", (c) => {
  const receiverId = c.req.param("receiverId");
  if (!getReceiver(receiverId)) {
    return c.json({ error: "not_found", message: `Receiver ${receiverId} not found` }, 404);
  }

  // Virtual accounts are derived from receiver — one per receiver
  const wallets = getBlockchainWallets(receiverId);
  const blockchainWalletId = wallets.length > 0
    ? wallets[0].id
    : `bw_${receiverId.slice(3, 15)}`;

  return c.json([
    {
      id: genId("virtualAccount"),
      banking_partner: "lead_bank",
      kyc_status: "approved",
      us: {
        ach: { routing_number: "021000021", account_number: "123456789012" },
        wire: { routing_number: "021000021", account_number: "123456789012" },
        rtp: { routing_number: "021000021", account_number: "123456789012" },
        swift_bic_code: "LEADUS33",
        account_type: "checking",
        beneficiary: {
          name: "Test Beneficiary",
          address_line_1: "123 Test St",
        },
        receiving_bank: {
          name: "Lead Bank",
          address_line_1: "456 Bank Ave",
        },
      },
      token: "USDC",
      blockchain_wallet_id: blockchainWalletId,
      receiver_id: receiverId,
    },
  ]);
});

// GET /v1/instances/:instanceId/receivers/:receiverId/blockchain-wallets
app.get("/:receiverId/blockchain-wallets", (c) => {
  const receiverId = c.req.param("receiverId");
  if (!getReceiver(receiverId)) {
    return c.json({ error: "not_found", message: `Receiver ${receiverId} not found` }, 404);
  }
  return c.json(getBlockchainWallets(receiverId));
});

// POST /v1/instances/:instanceId/receivers/:receiverId/blockchain-wallets
app.post("/:receiverId/blockchain-wallets", async (c) => {
  const body = await readJsonObject(c);
  const receiverId = c.req.param("receiverId");

  if (!getReceiver(receiverId)) {
    return c.json({ error: "not_found", message: `Receiver ${receiverId} not found` }, 404);
  }

  const err = requireFields(body, ["name", "address", "network"]);
  if (err) {
    return c.json({ error: "validation_error", message: err }, 400);
  }

  if (
    body.is_account_abstraction !== undefined &&
    typeof body.is_account_abstraction !== "boolean"
  ) {
    return c.json(
      { error: "validation_error", message: "is_account_abstraction must be a boolean" },
      400,
    );
  }

  if (!/^0x[a-fA-F0-9]{40}$/.test(body.address)) {
    return c.json(
      { error: "validation_error", message: "address must be a valid EVM address (0x + 40 hex chars)" },
      400,
    );
  }

  const wallet = {
    id: genId("blockchainWallet"),
    name: body.name,
    network: body.network,
    address: body.address,
    is_account_abstraction: body.is_account_abstraction ?? false,
    receiver_id: receiverId,
    signature_tx_hash: null,
  };
  storeBlockchainWallet(wallet);
  return c.json(wallet);
});

export default app;
