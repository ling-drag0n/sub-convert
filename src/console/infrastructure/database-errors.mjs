export function normalizeDatabaseError(error, kind) {
  if (String(error.code || "").startsWith("ERR_DATABASE_")) return error;
  const native = kind === "sqlite" ? Number(error.errcode) : String(error.code || "");
  let code;
  let status;
  if (isDatabaseUnavailable(error, kind)) {
    code = "ERR_DATABASE_UNAVAILABLE"; status = 503;
  } else if (native === "23505" || [1555, 2067].includes(native)) {
    code = "ERR_DATABASE_UNIQUE"; status = 409;
  } else if (native === "55P03" || [5, 6].includes(Number(native) & 255)) {
    code = "ERR_DATABASE_BUSY"; status = 503;
  } else if (native === "57014") {
    code = "ERR_DATABASE_TIMEOUT"; status = 504;
  } else if ((kind === "sqlite" && (native & 255) === 19)
    || (kind === "postgres" && String(native).startsWith("23"))) {
    code = "ERR_DATABASE_CONSTRAINT"; status = 409;
  } else return error;
  return Object.assign(new Error(error.message, { cause: error }), {
    name: "DatabaseError", code, status,
    driverCode: error.code, errcode: error.errcode,
  });
}

export function isDatabaseUnavailable(error, kind) {
  if (kind === "sqlite") return [10, 11, 13, 14, 26].includes(error.errcode & 255);
  const code = String(error.code || "");
  return code.startsWith("08") || [
    "57P01", "57P02", "57P03", "53300", "ECONNRESET", "ECONNREFUSED",
    "ETIMEDOUT", "EPIPE", "ERR_DATABASE_LOCK_LOST",
  ].includes(code);
}
