import { ProviderError, defineProvider, object, secrets, string } from "apps"

// imessage-mcp (https://github.com/santissimoo/imessage-mcp) runs as a LaunchAgent that `imessage-mcp install` sets up.
export const serverUrl = "http://127.0.0.1:4321/mcp"

export const provider = defineProvider({
  name: "Apple Messages v2",
  auth: {
    apiKey: secrets({ label: "API key", fields: object({ token: string({ minLength: 1 }) }) })
  },
  async health({ account, fetch, signal }) {
    const response = await fetch(serverUrl, {
      method: "POST",
      redirect: "error",
      signal,
      headers: { authorization: `Bearer ${account.fields.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    })
    if (response.status === 401) throw new ProviderError({ reason: "unauthorized", status: 401 })
    if (!response.ok) throw new Error(`imessage-mcp answered ${response.status}. Run \`imessage-mcp install\` on this Mac.`)
    return {}
  },
})
