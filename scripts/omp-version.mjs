import assert from "node:assert/strict";
import { access, appendFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const codingAgent = "@oh-my-pi/pi-coding-agent";
const packages = ["@oh-my-pi/pi-ai", codingAgent, "@oh-my-pi/pi-utils"];

/** Select the tested baseline, not the supported peer floor or a global CLI. */
export async function readOmpVerificationVersion(root) {
	const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
	const version = pkg.devDependencies?.[codingAgent];
	assert.ok(
		typeof version === "string" &&
			/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version),
		"Development dependencies must select an exact stable OMP version",
	);
	for (const name of packages) {
		assert.equal(
			pkg.devDependencies[name],
			version,
			`${name} must use the same OMP verification version`,
		);
		const range = pkg.peerDependencies?.[name];
		assert.ok(
			typeof range === "string" && Bun.semver.satisfies(version, range),
			`${name} OMP verification version must satisfy its supported peer range`,
		);
		const installed = JSON.parse(
			await readFile(join(root, "node_modules", name, "package.json"), "utf8"),
		);
		assert.equal(
			installed.name,
			name,
			`Unexpected installed package for ${name}`,
		);
		assert.equal(
			installed.version,
			version,
			`${name} installed version does not match package.json; run bun ci`,
		);
	}
	return version;
}

export async function readOmpVerificationEntry(root, version) {
	const packageRoot = join(root, "node_modules", codingAgent);
	const pkg = JSON.parse(
		await readFile(join(packageRoot, "package.json"), "utf8"),
	);
	assert.equal(
		pkg.version,
		version,
		"Installed OMP version does not match the verification baseline",
	);
	assert.equal(
		typeof pkg.bin?.omp,
		"string",
		"Installed OMP package exposes no omp executable",
	);
	const entry = join(packageRoot, pkg.bin.omp);
	await access(entry);
	return entry;
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	try {
		const version = await readOmpVerificationVersion(
			fileURLToPath(new URL("../", import.meta.url)),
		);
		if (process.env.GITHUB_OUTPUT)
			await appendFile(process.env.GITHUB_OUTPUT, `version=${version}\n`);
		console.log(version);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
