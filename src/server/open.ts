// `bun run open`: sign this browser in once and open the app.
import { bootstrapUrl } from "./security";

const url = bootstrapUrl();
console.log(`opening ${url.replace(/t=.*/, "t=…")}`);
await Bun.spawn(process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : ["open", "-a", "Google Chrome", url]).exited;
