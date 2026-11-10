/**
 * Shared assertions for the jobkeeper test files.
 *
 * Split out when `smoke.ts` grew to 118 checks and 35 s: the core grace/wake/log behaviour, the
 * `jobs wait` semantics, and the Windows orphan heuristic are three different subjects that fail for
 * three different reasons, so a failure should name its own file.
 */

let failures = 0;

export const ok = (label: string) => console.log(`ok   ${label}`);

export const fail = (label: string, detail?: string) => {
	failures++;
	console.log(`FAIL ${label}${detail ? `\n     ${detail}` : ""}`);
};

export const check = (label: string, condition: boolean, detail?: string) =>
	condition ? ok(label) : fail(label, detail);

/** Print the verdict and exit non-zero on any failure. Called at the end of each file. */
export function done(suite: string): never {
	console.log(failures === 0 ? `\nall ${suite} checks pass` : `\n${failures} FAILED`);
	process.exit(failures === 0 ? 0 : 1);
}

/** Count of failures so far, for a file that wants to check it mid-run. */
export const failureCount = () => failures;
