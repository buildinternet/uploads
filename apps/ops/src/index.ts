// The worker entry exports only its handler: workerd rejects any other
// named export from the main module. The server lives in server.ts.
import { createHandler } from "./server";

export default createHandler();
