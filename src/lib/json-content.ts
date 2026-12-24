/** Whether a request or response says its body is JSON: exactly application/json, in any letter case, with or without parameters such as a charset. */
export function isJson(headers: Headers): boolean {
  return headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
}
