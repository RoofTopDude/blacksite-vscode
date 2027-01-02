/* Names that suggest secrets or personal data. A suggestion for the tick boxes, never a protection. */

/** Columns that start unticked. */
export function looksPrivate(column: string): boolean {
  const words = column.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  return /(?:^|_)(?:pass(?:word|wd|code|phrase)?|pwd|secret|token|api_?key|private_?key|salt|hash|digest|credentials?|otp|totp|mfa|recovery|session|cookie|e_?mail|phone|mobile|ssn|social_security|tax_?id|passport|national_id|dob|birth(?:day|date)?|date_of_birth|address|street|postal|postcode|zip|iban|account_number|routing|card|cvv|cvc|ip|ip_address|latitude|longitude)(?:_|$|\d)/.test(words)
    || /(?:password|secret|token|apikey|privatekey|encrypted)/.test(words.replace(/_/g, ""));
}
