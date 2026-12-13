import { randomBytes } from "node:crypto";

// Prints fresh secrets for .env. Run: npm run gen:secrets
console.log(`TOKEN_ENC_KEY=${randomBytes(32).toString("base64")}`);
console.log(`JWT_SECRET=${randomBytes(48).toString("base64url")}`);
console.log(`ADMIN_TOKEN=${randomBytes(32).toString("base64url")}`);
