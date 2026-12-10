// SPDX-License-Identifier: MIT
// End-to-end verification of superradcompany/unkernel fork features:
// 1. SMP (32-bit and memory64)
// 2. memory64 (> 4 GiB guest RAM, UP and SMP)
// 3. Live CPU hotplug (scale up from 1 -> 4, down -> 2, back up -> 3 while user tasks run)
// 4. AF_VSOCK SOCK_DGRAM (guest <-> host round-trip and guest <-> guest loopback)

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
});
