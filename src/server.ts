import { agnes } from "./case-review/agnes.ts";
import { service } from "./case-review/service.ts";

const key = process.env.AGNES_API_KEY;
if (!key?.trim()) {
  console.error("Configure AGNES_API_KEY on the server.");
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8080);
service(agnes(key)).listen(port, process.env.HOST ?? "127.0.0.1");
