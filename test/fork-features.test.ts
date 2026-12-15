// SPDX-License-Identifier: MIT
// End-to-end verification of superradcompany/unkernel fork features:
// 1. SMP (32-bit and memory64)
// 2. memory64 (> 4 GiB guest RAM, UP and SMP)
// 3. Live CPU hotplug (scale up from 1 -> 4, down -> 2, back up -> 3 while user tasks run)
// 4. AF_VSOCK SOCK_DGRAM (guest <-> host round-trip and guest <-> guest loopback)

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, MemoryFs } from "../js/node.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle32 = path.join(root, "vendor/build/bundle/unkernel.wasm");
const bundle64 = path.join(root, "vendor/build/bundle/unkernel-m64.wasm");
const dgramBin = path.join(root, "vendor/build/test-vsock-dgram");

describe("superradcompany/unkernel fork features", () => {
	it("supports SMP (4 vCPUs on 32-bit bundle)", { timeout: 60_000 }, async () => {
		const vm = await createKernel({
			kernel: bundle32,
			cpus: 4,
			memoryMiB: 256,
		});
		try {
			const res = await vm.exec("sh", ["-c", "nproc && cat /sys/devices/system/cpu/online"]);
			assert.equal(res.exitCode, 0, res.stderr);
			const [nproc, online] = res.stdout.trim().split("\n");
			assert.equal(nproc, "4");
			assert.equal(online, "0-3");
			assert.equal(vm.memory64, false);
		} finally {
			await vm.stop();
		}
	});

	it("supports live CPU hotplug up, down, and back up with active user tasks", { timeout: 90_000 }, async () => {
		const vm = await createKernel({
			kernel: bundle32,
			cpus: 1,
			maxCpus: 4,
			memoryMiB: 256,
		});
		try {
			// Booted with 1 online CPU, 4 possible CPUs.
			let res = await vm.exec("sh", ["-c", "nproc && cat /sys/devices/system/cpu/possible"]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.equal(res.stdout.trim().split("\n")[0], "1");
			assert.equal(res.stdout.trim().split("\n")[1], "0-3");

			// Hotplug UP: 1 -> 4
			const up4 = await vm.setCpus(4);
			assert.equal(up4, 4);
			res = await vm.exec("sh", ["-c", "nproc && cat /sys/devices/system/cpu/online"]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.equal(res.stdout.trim().split("\n")[0], "4");
			assert.equal(res.stdout.trim().split("\n")[1], "0-3");

			// Spawn sleeping user processes across CPUs, then hotplug DOWN: 4 -> 2
			res = await vm.exec("sh", ["-c", "sleep 30 >/dev/null 2>&1 & echo $!; sleep 30 >/dev/null 2>&1 & echo $!; sleep 30 >/dev/null 2>&1 & echo $!; sleep 30 >/dev/null 2>&1 & echo $!"]);
			assert.equal(res.exitCode, 0, res.stderr);
			const pids = res.stdout.trim().split("\n");

			const down2 = await vm.setCpus(2);
			assert.equal(down2, 2);
			res = await vm.exec("sh", ["-c", `nproc && cat /sys/devices/system/cpu/online && kill -0 ${pids.join(" ")}`]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.equal(res.stdout.trim().split("\n")[0], "2");
			assert.equal(res.stdout.trim().split("\n")[1], "0-1");

			// Hotplug BACK UP: 2 -> 3 (exercises re-onlining CPU 2 on a fresh worker thread!)
			const up3 = await vm.setCpus(3);
			assert.equal(up3, 3);
			res = await vm.exec("sh", ["-c", "nproc && cat /sys/devices/system/cpu/online"]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.equal(res.stdout.trim().split("\n")[0], "3");
			assert.equal(res.stdout.trim().split("\n")[1], "0-2");

			// Down to 1 CPU
			const down1 = await vm.setCpus(1);
			assert.equal(down1, 1);
			res = await vm.exec("sh", ["-c", "nproc"]);
			assert.equal(res.stdout.trim(), "1");
		} finally {
			await vm.stop();
		}
	});

	it("supports memory64 (> 4 GiB RAM) with SMP", { timeout: 90_000 }, async () => {
		assert.ok(existsSync(bundle64), `missing ${bundle64}`);
		const vm = await createKernel({
			kernel: bundle64,
			cpus: 2,
			memoryMiB: 4608, // 4.5 GiB (> 4 GiB 32-bit Wasm limit)
		});
		try {
			assert.equal(vm.memory64, true);
			assert.equal(vm.memoryMiB, 4608);
			const res = await vm.exec("sh", ["-c", "nproc && awk '/MemTotal:/ {print $2}' /proc/meminfo"]);
			assert.equal(res.exitCode, 0, res.stderr);
			const [nproc, memKbStr] = res.stdout.trim().split("\n");
			assert.equal(nproc, "2");
			const memKb = Number(memKbStr);
			assert.ok(memKb > 4_200_000, `expected MemTotal > 4.2 GiB, got ${memKb} KiB`);
		} finally {
			await vm.stop();
		}
	});

	it("supports live memory growth and shrink via kwballoon (32-bit and memory64 > 4 GiB)", { timeout: 90_000 }, async () => {
		// 1. 32-bit SMP: boot at 256 MiB with 1024 MiB ceiling, grow to 768 MiB, shrink to 384 MiB
		const vm = await createKernel({
			kernel: bundle32,
			cpus: 2,
			memoryMiB: 256,
			maxMemoryMiB: 1024,
		});
		try {
			const memTotalKiB = async () => {
				const r = await vm.exec("sh", ["-c", "awk '/MemTotal:/ {print $2}' /proc/meminfo"]);
				assert.equal(r.exitCode, 0, r.stderr);
				return Number(r.stdout.trim());
			};

			assert.equal(vm.memoryMiB, 256);
			assert.equal(vm.maxMemoryMiB, 1024);
			const bootKb = await memTotalKiB();
			assert.ok(bootKb > 180_000 && bootKb < 265_000, `expected boot MemTotal ~256 MiB, got ${bootKb} KiB`);

			// Grow live: 256 -> 768 MiB
			const grown = await vm.setMemory!(768);
			assert.equal(grown, 768);
			assert.equal(vm.memoryMiB, 768);
			const grownKb = await memTotalKiB();
			assert.ok(grownKb > 700_000 && grownKb < 790_000, `expected grown MemTotal ~768 MiB, got ${grownKb} KiB`);

			// Verify guest can actually allocate & touch > 400 MiB of newly grown RAM
			const allocRes = await vm.exec("sh", ["-c", "mkdir -p /mnt/mem && mount -t tmpfs -o size=500M tmpfs /mnt/mem && dd if=/dev/zero of=/mnt/mem/big bs=1M count=400 2>/dev/null && umount /mnt/mem && echo ok"]);
			assert.equal(allocRes.exitCode, 0, allocRes.stderr);
			assert.equal(allocRes.stdout.trim(), "ok");

			// Shrink live: 768 -> 384 MiB
			const shrunk = await vm.setMemory!(384);
			assert.equal(shrunk, 384);
			assert.equal(vm.memoryMiB, 384);
			const shrunkKb = await memTotalKiB();
			assert.ok(shrunkKb > 310_000 && shrunkKb < 400_000, `expected shrunk MemTotal ~384 MiB, got ${shrunkKb} KiB`);
		} finally {
			await vm.stop();
		}

		// 2. memory64: boot at 512 MiB with 5120 MiB (5 GiB) ceiling, grow live past 4 GiB to 4608 MiB!
		const vm64 = await createKernel({
			kernel: bundle64,
			cpus: 1,
			memoryMiB: 512,
			maxMemoryMiB: 5120,
		});
		try {
			assert.equal(vm64.memory64, true);
			assert.equal(vm64.memoryMiB, 512);
			assert.equal(vm64.maxMemoryMiB, 5120);
			const r0 = await vm64.exec("sh", ["-c", "awk '/MemTotal:/ {print $2}' /proc/meminfo"]);
			const kb0 = Number(r0.stdout.trim());
			assert.ok(kb0 > 350_000 && kb0 < 530_000, `expected 512 MiB boot on 5 GiB ceiling, got ${kb0} KiB`);

			const grown64 = await vm64.setMemory!(4608);
			assert.equal(grown64, 4608);
			const r1 = await vm64.exec("sh", ["-c", "awk '/MemTotal:/ {print $2}' /proc/meminfo"]);
			const kb1 = Number(r1.stdout.trim());
			assert.ok(kb1 > 4_400_000, `expected > 4.2 GiB after live grow, got ${kb1} KiB`);
		} finally {
			await vm64.stop();
		}
	});

	it("supports AF_VSOCK SOCK_DGRAM guest <-> host and loopback", { timeout: 60_000 }, async () => {
		assert.ok(existsSync(dgramBin), `missing ${dgramBin}`);
		const memfs = new MemoryFs({
			"test-vsock-dgram": readFileSync(dgramBin),
		});
		const vm = await createKernel({
			kernel: bundle32,
			cpus: 2,
			memoryMiB: 256,
			mounts: { "/mnt/test": memfs },
		});
		try {
			assert.ok(vm.vsock?.bindDgram, "vm.vsock.bindDgram missing");
			const received: string[] = [];
			const sock = vm.vsock.bindDgram(5555, (dgram) => {
				const text = new TextDecoder().decode(dgram.data);
				received.push(`${dgram.srcCid}:${dgram.srcPort}:${text}`);
				sock.send(dgram.srcPort, `echo:${text}`);
			});
			try {
				const res = await vm.exec("sh", ["-c", "cp /mnt/test/test-vsock-dgram /tmp/t && chmod +x /tmp/t && /tmp/t 5555"]);
				assert.equal(res.exitCode, 0, `stdout=${res.stdout} stderr=${res.stderr}`);
				assert.match(res.stdout, /host_reply=2:5555:echo:ping-from-guest/);
				assert.match(res.stdout, /loopback_reply=3:\d+:loop-msg/);
				assert.equal(received.length, 1);
				assert.match(received[0]!, /^3:\d+:ping-from-guest$/);
			} finally {
				sock.close();
			}
		} finally {
			await vm.stop();
		}
	});

	it("supports live kwblk disk capacity growth via resizeDisk()", { timeout: 60_000 }, async () => {
		let size = 4 * 1024 * 1024;
		let backing = new Uint8Array(size);
		const disk = {
			get size() {
				return size;
			},
			read(off: number, views: Uint8Array[]) {
				let pos = off;
				for (const v of views) {
					v.set(backing.subarray(pos, pos + v.length));
					pos += v.length;
				}
			},
			write(off: number, views: Uint8Array[]) {
				let pos = off;
				for (const v of views) {
					backing.set(v, pos);
					pos += v.length;
				}
			},
		};
		const vm = await createKernel({
			kernel: bundle32,
			cpus: 2,
			memoryMiB: 256,
			disks: [disk],
		});
		try {
			let res = await vm.exec("sh", ["-c", "cat /sys/block/wda/size"]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.equal(Number(res.stdout.trim()) * 512, 4 * 1024 * 1024);

			// Grow host disk live from 4 MiB to 12 MiB and notify guest kwblk.
			const nextSize = 12 * 1024 * 1024;
			const nextBacking = new Uint8Array(nextSize);
			nextBacking.set(backing);
			backing = nextBacking;
			size = nextSize;

			const acked = await vm.resizeDisk!(0);
			assert.equal(acked, nextSize);

			res = await vm.exec("sh", ["-c", "cat /sys/block/wda/size"]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.equal(Number(res.stdout.trim()) * 512, nextSize);

			// Verify guest can read/write sectors past the original 4 MiB boundary.
			res = await vm.exec("sh", [
				"-c",
				"printf 'grown-sector-ok\\n' | dd of=/dev/wda bs=512 seek=16384 conv=notrunc 2>/dev/null && dd if=/dev/wda bs=512 skip=16384 count=1 2>/dev/null | head -n 1",
			]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.equal(res.stdout.trim(), "grown-sector-ok");
		} finally {
			await vm.stop();
		}
	});

	for (const kernel of [bundle32, bundle64]) {
		for (const cpus of [1, 2]) {
			it(`refreshes an externally grown worker FileDisk on ${cpus} CPU(s), ${path.basename(kernel)}`, { timeout: 60_000 }, async (t) => {
				const dir = mkdtempSync(path.join(tmpdir(), "kwblk-"));
				t.after(() => rmSync(dir, { recursive: true, force: true }));
				const file = path.join(dir, "disk.raw");
				const mib = 1024 * 1024;
				writeFileSync(file, new Uint8Array(4 * mib));
				const vm = await createKernel({
					kernel, cpus, worker: true, memoryMiB: 256,
					disks: [{ kind: "file", path: file, readOnly: true }],
				});
				try {
					assert.equal((await vm.exec("cat", ["/sys/block/wda/size"])).stdout.trim(), "8192");
					appendFileSync(file, new Uint8Array(8 * mib).fill(65));
					assert.equal(await vm.resizeDisk!(0), 12 * mib);
					// Let the first worker stats update include any direct reads from boot.
					if (cpus > 1) await new Promise((resolve) => setTimeout(resolve, 600));
					const direct = vm.stats().block.direct;
					// Each job reads a separate, previously inaccessible MiB. Fork distributes jobs across CPUs.
					for (let round = 0; round < 5; round++) {
						const result = await vm.exec("sh", ["-c",
							"echo 3 > /proc/sys/vm/drop_caches; for i in $(seq 4 11); do (dd if=/dev/wda bs=1M skip=$i count=1 2>/dev/null | tr -cd A | wc -c) & done; wait",
						]);
						assert.equal(result.exitCode, 0, result.stderr);
						assert.deepEqual(result.stdout.trim().split(/\s+/).map(Number), Array(8).fill(mib));
						if (cpus === 1) break;
						// Worker statistics are published every 500 ms.
						await new Promise((resolve) => setTimeout(resolve, 600));
						if (vm.stats().block.direct > direct) break;
					}
					if (cpus > 1) assert.ok(vm.stats().block.direct > direct, "expected reads served on CPU 1");
				} finally {
					await vm.stop();
				}
			});
		}
	}

	it("supports built-in IPv6 networking (::1 loopback and /proc/net/if_inet6)", { timeout: 60_000 }, async () => {
		const vm = await createKernel({
			kernel: bundle32,
			cpus: 1,
			memoryMiB: 256,
		});
		try {
			const res = await vm.exec("sh", [
				"-c",
				"test -f /proc/net/if_inet6 && cat /proc/net/if_inet6",
			]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.match(res.stdout, /00000000000000000000000000000001/);
		} finally {
			await vm.stop();
		}
	});

	it("scales down multi-CPU kw.smp=boot guests to 1 CPU and snapshots/restores with offline CPUs", { timeout: 90_000 }, async () => {
		const vm = await createKernel({
			kernel: bundle32,
			cpus: 4,
			maxCpus: 4,
			memoryMiB: 256,
			cmdline: "kw.smp=boot",
		});
		let snap;
		try {
			let res = await vm.exec("sh", ["-c", "nproc && cat /sys/devices/system/cpu/online"]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.deepEqual(res.stdout.trim().split("\n"), ["4", "0-3"]);

			assert.equal(await vm.setCpus(1), 1);
			res = await vm.exec("sh", ["-c", "nproc && cat /sys/devices/system/cpu/online"]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.deepEqual(res.stdout.trim().split("\n"), ["1", "0"]);

			assert.equal(await vm.setCpus(2), 2);
			snap = await vm.snapshot({ stop: true });
			assert.equal(snap.cpus, 2);
		} finally {
			await vm.stop().catch(() => {});
		}

		const restored = await createKernel({
			kernel: bundle32,
			cpus: snap.cpus,
			maxCpus: 4,
			memoryMiB: 256,
			restore: snap,
		});
		try {
			let res = await restored.exec("sh", ["-c", "nproc && cat /sys/devices/system/cpu/online"]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.deepEqual(res.stdout.trim().split("\n"), ["2", "0-1"]);

			assert.equal(await restored.setCpus(4), 4);
			assert.equal(await restored.setCpus(1), 1);
			res = await restored.exec("sh", ["-c", "nproc && cat /sys/devices/system/cpu/online"]);
			assert.equal(res.exitCode, 0, res.stderr);
			assert.deepEqual(res.stdout.trim().split("\n"), ["1", "0"]);
		} finally {
			await restored.stop();
		}
	});

	it("rolls back failed live memory shrink atomically without panicking under /dev/shm pressure", { timeout: 90_000 }, async () => {
		const vm = await createKernel({
			kernel: bundle32,
			cpus: 2,
			maxCpus: 4,
			memoryMiB: 512,
			maxMemoryMiB: 768,
			cmdline: "kw.smp=boot",
		});
		try {
			const memTotalKiB = async () => {
				const r = await vm.exec("sh", ["-c", "awk '/MemTotal:/ {print $2}' /proc/meminfo"]);
				assert.equal(r.exitCode, 0, r.stderr);
				return Number(r.stdout.trim());
			};

			const beforeKb = await memTotalKiB();
			assert.ok(beforeKb > 440_000, `expected ~512 MiB MemTotal, got ${beforeKb} KiB`);

			// Impossible shrink below live floor fails and leaves guest RAM completely unchanged.
			await assert.rejects(() => vm.setMemory!(64), /errno -12/);
			assert.equal(vm.memoryMiB, 512);
			const afterFloorFailKb = await memTotalKiB();
			assert.equal(afterFloorFailKb, beforeKb);

			// Allocate 150 MiB in tmpfs (/dev/shm) and attempt shrink to 192 MiB three times:
			// must reject cleanly without OOM/panic and leave RAM and tmpfs data intact.
			const fill = await vm.exec("sh", ["-c", "mkdir -p /dev/shm && mount -t tmpfs -o size=200M tmpfs /dev/shm 2>/dev/null || true; dd if=/dev/zero of=/dev/shm/blob bs=1M count=150 2>/dev/null && stat -c %s /dev/shm/blob"]);
			assert.equal(fill.exitCode, 0, fill.stderr);
			assert.equal(fill.stdout.trim(), String(150 * 1024 * 1024));

			for (let i = 0; i < 3; i++) {
				await assert.rejects(() => vm.setMemory!(192), /errno -12/);
				assert.equal(vm.memoryMiB, 512);
				const kb = await memTotalKiB();
				assert.equal(kb, beforeKb);
			}
			const check = await vm.exec("sh", ["-c", "stat -c %s /dev/shm/blob"]);
			assert.equal(check.exitCode, 0, check.stderr);
			assert.equal(check.stdout.trim(), String(150 * 1024 * 1024));

			// Snapshot while effective memory (512 MiB) is below linear ceiling (768 MiB),
			// restore, and verify effective memoryMiB and first rejected shrink stay at 512 MiB.
			await vm.exec("sh", ["-c", "rm -f /dev/shm/blob"]);
			const snap = await vm.snapshot({ stop: true });
			assert.equal(snap.memoryMiB, 512);
			const restored = await createKernel({
				kernel: bundle32,
				cpus: snap.cpus,
				maxCpus: 4,
				memoryMiB: 512,
				maxMemoryMiB: 768,
				restore: snap,
			});
			try {
				assert.equal(restored.memoryMiB, 512);
				assert.equal(restored.maxMemoryMiB, 768);
				const beforeRestoredKb = Number((await restored.exec("sh", ["-c", "awk '/MemTotal:/ {print $2}' /proc/meminfo"])).stdout.trim());
				assert.equal(beforeRestoredKb, beforeKb);
				await assert.rejects(() => restored.setMemory!(64), /errno -12/);
				assert.equal(restored.memoryMiB, 512);
				const afterRestoredKb = Number((await restored.exec("sh", ["-c", "awk '/MemTotal:/ {print $2}' /proc/meminfo"])).stdout.trim());
				assert.equal(afterRestoredKb, beforeKb);
			} finally {
				await restored.stop();
			}
		} finally {
			await vm.stop().catch(() => {});
		}
	});

	it("syncs WorkerKernel.memoryMiB and gates early setMemory() during boot", { timeout: 60_000 }, async () => {
		// 1. Boot-shortfall case: call setMemory(65) immediately after createKernel()
		//    without waiting for exec() — must wait for kw_balloon_init, reject with -12,
		//    and sync WorkerKernel.memoryMiB to the effective post-boot floor (>64 MiB).
		const vm = await createKernel({
			kernel: bundle32,
			worker: true,
			cpus: 2,
			memoryMiB: 64,
			maxMemoryMiB: 768,
		});
		try {
			await assert.rejects(() => vm.setMemory!(65), /errno -12/);
			const effectiveMiB = vm.memoryMiB;
			assert.ok(effectiveMiB > 64 && effectiveMiB < 768, `expected WorkerKernel.memoryMiB to reflect boot shortfall (>64, <768), got ${effectiveMiB}`);

			const snap = await vm.snapshot({ stop: true });
			assert.equal(snap.memoryMiB, effectiveMiB);
		} finally {
			await vm.stop().catch(() => {});
		}

		// 2. Normal 512/768 MiB boot: calling setMemory(65) immediately after createKernel()
		//    must NOT clobber kw_balloon_init's 512 MiB boot target or falsely resolve.
		const vm512 = await createKernel({
			kernel: bundle32,
			worker: true,
			cpus: 2,
			memoryMiB: 512,
			maxMemoryMiB: 768,
		});
		try {
			await assert.rejects(() => vm512.setMemory!(65), /errno -12/);
			assert.equal(vm512.memoryMiB, 512);
			const res = await vm512.exec("sh", ["-c", "awk '/MemTotal:/ {print $2}' /proc/meminfo"]);
			assert.equal(res.exitCode, 0, res.stderr);
			const memKiB = Number(res.stdout.trim());
			assert.ok(memKiB > 440_000, `expected guest MemTotal to stay ~512 MiB after early rejected shrink, got ${memKiB} KiB`);
		} finally {
			await vm512.stop().catch(() => {});
		}
	});
});
