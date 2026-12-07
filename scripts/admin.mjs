// Make an admin account. Runs only on the machine that hosts Tourcut, so nobody
// can become admin through the website.
//
//   npm run admin -- you@example.com          create an admin (asks for a password)
//                                             or promote an existing account
//   npm run admin -- you@example.com --remove make that admin a regular user again
//   npm run admin -- --list                   show who is admin
import readline from "node:readline";
import * as auth from "../src/auth/store.js";

const args = process.argv.slice(2);
const email = args.find((a) => !a.startsWith("--"));

function ask(q, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => rl.output.write(s.startsWith(q) ? s : s.includes("\n") ? "\n" : "");
    rl.question(q, (a) => (rl.close(), resolve(a)));
  });
}

if (args.includes("--list")) {
  const admins = auth.listUsers().filter((u) => u.role === "admin");
  console.log(admins.length ? admins.map((u) => `  ${u.email}${u.disabled ? " (disabled)" : ""}`).join("\n") : "  No admins yet.");
  process.exit(0);
}
if (!email) {
  console.log("Usage: npm run admin -- you@example.com   (add --remove to take admin rights away, --list to show admins)");
  process.exit(1);
}

const existing = auth.findByEmail(email);
if (args.includes("--remove")) {
  if (!existing || existing.role !== "admin") (console.log(`${email} isn't an admin.`), process.exit(1));
  auth.updateUser(existing.id, { role: "user" });
  console.log(`${existing.email} is now a regular user.`);
  process.exit(0);
}
if (existing) {
  if (existing.role === "admin") console.log(`${existing.email} is already an admin.`);
  else {
    auth.updateUser(existing.id, { role: "admin" });
    console.log(`${existing.email} is now an admin. They'll see Admin in their menu next time a page loads.`);
  }
  process.exit(0);
}
const pw = await ask(`Password for ${email}: `, true);
const bad = auth.validatePassword(pw);
if (bad) (console.log(bad), process.exit(1));
const again = await ask("Same password again: ", true);
if (again !== pw) (console.log("The passwords don't match."), process.exit(1));
try {
  const u = auth.createUser(email, pw, { role: "admin" });
  console.log(`Admin account created for ${u.email}. Log in at http://localhost:3000/login`);
} catch (e) {
  console.log(e.message);
  process.exit(1);
}
