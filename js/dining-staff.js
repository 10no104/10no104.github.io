// Queen and Duke share one staff session per location.
const SUPABASE_CONFIG = {
  url: "https://pzhzdjsjfdzbzkhnaxmc.supabase.co",
  anonKey: "sb_publishable_3Ox2JIQXVLwusT-xzIMJ4g_YXTR5q8e"
};
const STAFF_PIN_LOGIN_URL = `${SUPABASE_CONFIG.url}/functions/v1/dining-staff-pin-login`;

function createDiningStaffClient() {
  if (!window.supabase?.createClient) throw new Error("Supabase client did not load");
  return window.supabase.createClient(
    SUPABASE_CONFIG.url,
    SUPABASE_CONFIG.anonKey,
    {
      auth: {
        storageKey: DINING_STAFF_KEY,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false
      }
    }
  );
}

// A dashboard refresh issues several reads together. Only share an unfinished
// permission check for this exact session, never a previous authorization.
const pendingAdminChecks = new Map();
function verifyDiningAdmin(session) {
  const token = session?.access_token;
  if (!token) return Promise.resolve(false);
  if (!pendingAdminChecks.has(token)) {
    pendingAdminChecks.set(token, checkDiningAdmin(session).finally(() => pendingAdminChecks.delete(token)));
  }
  return pendingAdminChecks.get(token);
}

async function checkDiningAdmin(session) {
  if (!session?.access_token) return false;
  const response = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/rpc/is_dining_admin`, {
    method: "POST",
    signal: AbortSignal.timeout?.(20000),
    headers: {
      apikey: SUPABASE_CONFIG.anonKey,
      Authorization: `Bearer ${session.access_token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ p_branch: QR_STORE })
  });
  // A server or rate-limit failure is not proof of an expired staff session.
  if (!response.ok && ![401, 403].includes(response.status)) {
    throw Object.assign(new Error("Staff access check unavailable"), { status: response.status });
  }
  if (!response.ok) return false;
  const allowed = await response.json();
  if (typeof allowed !== "boolean") throw new Error("Invalid staff access response");
  return allowed;
}

async function endDiningStaffSession(client) {
  try {
    await client.rpc("end_dining_staff_session");
  } catch (error) {
    console.warn("Could not revoke the staff PIN session", error);
  }
  await client.auth.signOut({ scope: "local" });
}

async function loginDiningStaff(client, pin, page) {
  const response = await fetch(STAFF_PIN_LOGIN_URL, {
    method: "POST",
    signal: AbortSignal.timeout?.(20000),
    headers: {
      apikey: SUPABASE_CONFIG.anonKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ pin })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload?.error || "Staff PIN sign-in failed");
  }

  const { data, error } = await client.auth.verifyOtp({
    token_hash: payload.token_hash,
    type: payload.token_type || "email"
  });
  if (error) throw error;
  const staffSession = data.session;

  try {
    const { data: activation, error: activationError } = await client.rpc(
      "activate_dining_staff_session",
      { p_challenge: payload.challenge }
    );
    if (activationError || !activation?.ok || !(await verifyDiningAdmin(staffSession))) {
      throw activationError || new Error(`This PIN cannot open ${page} at this location.`);
    }
  } catch (reason) {
    // A new PIN session must not survive a failed initial authorization.
    await endDiningStaffSession(client);
    throw reason;
  }
  return staffSession;
}
