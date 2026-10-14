export type JsonRequestResult<T> =
  | { kind: "response"; response: Response; body: T }
  | { kind: "network-error" }
  | { kind: "unreadable-response"; response: Response };

export async function requestJson<T>(request: () => Promise<Response>): Promise<JsonRequestResult<T>> {
  let response: Response;
  try {
    response = await request();
  } catch {
    return { kind: "network-error" };
  }

  try {
    return { kind: "response", response, body: await response.json() as T };
  } catch {
    return { kind: "unreadable-response", response };
  }
}