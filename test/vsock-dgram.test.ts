// SPDX-License-Identifier: MIT
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	VSOCK_GUEST_CID,
	VSOCK_HEADER_SIZE,
	VSOCK_HOST_CID,
	VSOCK_OP_RW,
	VSOCK_TYPE_DGRAM,
	VsockHost,
	decodeVsockHeader,
	encodeVsockPacket,
} from "../js/core/vsock.ts";

describe("VsockHost SOCK_DGRAM", () => {
	it("delivers guest datagrams to bound host sockets and sends replies back", async () => {
		const sent: Uint8Array[] = [];
		const host = new VsockHost({ send: (pkt) => sent.push(pkt) });
		host.deviceReady(VSOCK_GUEST_CID, 65536);

		const sock = host.bindDgram(5001);
		assert.equal(sock.port, 5001);

		const guestPayload = new TextEncoder().encode("hello-dgram");
		host.receive(encodeVsockPacket({
			srcCid: VSOCK_GUEST_CID,
			dstCid: VSOCK_HOST_CID,
			srcPort: 42001,
			dstPort: 5001,
			type: VSOCK_TYPE_DGRAM,
			op: VSOCK_OP_RW,
			flags: 0,
			bufAlloc: 0,
			fwdCnt: 0,
		}, guestPayload));

		const received = await sock.recv();
		assert.ok(received);
		assert.equal(received.srcCid, VSOCK_GUEST_CID);
		assert.equal(received.srcPort, 42001);
		assert.equal(received.dstPort, 5001);
		assert.deepEqual(received.data, guestPayload);

		sock.send(received.srcPort, "pong-dgram");
		assert.equal(sent.length, 1);
		const hdr = decodeVsockHeader(sent[0]!);
		assert.equal(hdr.srcCid, VSOCK_HOST_CID);
		assert.equal(hdr.dstCid, VSOCK_GUEST_CID);
		assert.equal(hdr.srcPort, 5001);
		assert.equal(hdr.dstPort, 42001);
		assert.equal(hdr.type, VSOCK_TYPE_DGRAM);
		assert.equal(hdr.op, VSOCK_OP_RW);
		assert.equal(new TextDecoder().decode(sent[0]!.subarray(VSOCK_HEADER_SIZE)), "pong-dgram");

		sock.close();
		assert.equal(await sock.recv(), null);
	});

	it("silently drops datagrams for unbound ports without sending RST", () => {
		const sent: Uint8Array[] = [];
		const host = new VsockHost({ send: (pkt) => sent.push(pkt) });
		host.receive(encodeVsockPacket({
			srcCid: VSOCK_GUEST_CID,
			dstCid: VSOCK_HOST_CID,
			srcPort: 42002,
			dstPort: 5999,
			type: VSOCK_TYPE_DGRAM,
			op: VSOCK_OP_RW,
			flags: 0,
			bufAlloc: 0,
			fwdCnt: 0,
		}, new Uint8Array([1, 2, 3])));
		assert.equal(sent.length, 0);
		assert.equal(host.stats.violations, 0);
	});

	it("allocates ephemeral port when binding port 0 and rejects duplicate port", () => {
		const host = new VsockHost({ send: () => {} });
		const s1 = host.bindDgram(0);
		assert.ok(s1.port >= 49152);
		assert.throws(() => host.bindDgram(s1.port), /EADDRINUSE|already bound/);
		s1.close();
	});
});
