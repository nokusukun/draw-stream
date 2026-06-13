// Server-side WebRTC peer using werift (pure TS, verified to run under Bun).
// We create the *unreliable, unordered* data channel (maxRetransmits: 0) so input
// behaves like UDP, then offer; the browser answers. Input arrives as binary
// datagrams; ping/pong rides the same channel for RTT measurement.
import { RTCPeerConnection, RTCIceCandidate } from "werift";
import type { RTCDataChannel } from "werift";
import { decodeDatagram, encodePong, KIND_INPUT, KIND_PING } from "../protocol/binary";
import type { InputSample } from "../protocol/binary";

export type SignalMessage =
  | { t: "offer"; sdp: string }
  | { t: "answer"; sdp: string }
  | { t: "ice"; candidate: string; sdpMid?: string; sdpMLineIndex?: number };

export type ConnState = "new" | "connecting" | "connected" | "disconnected" | "closed" | "failed";

export interface WebRtcCallbacks {
  onInput: (samples: InputSample[], tBase: number, receiptNow: number) => void;
  onState: (state: ConnState) => void;
  onChannelOpen: () => void;
  onChannelClose: () => void;
  sendSignal: (msg: SignalMessage) => void;
  now: () => number;
}

export class WebRtcSession {
  private pc: RTCPeerConnection;
  private dc: RTCDataChannel | null = null;
  private closed = false;

  constructor(private readonly cb: WebRtcCallbacks) {
    // Empty ICE servers: LAN-only, host candidates are enough and we stay offline-friendly.
    this.pc = new RTCPeerConnection({ iceServers: [] });

    this.pc.onIceCandidate.subscribe((candidate) => {
      if (this.closed || !candidate) return;
      this.cb.sendSignal({
        t: "ice",
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex,
      });
    });

    this.pc.connectionStateChange.subscribe((state) => {
      this.cb.onState(state as ConnState);
    });
  }

  /** Create the data channel + offer; returns the SDP to hand to the client. */
  async createOffer(): Promise<void> {
    this.dc = this.pc.createDataChannel("input", {
      ordered: false,
      maxRetransmits: 0,
    });
    this.wireChannel(this.dc);

    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.cb.sendSignal({ t: "offer", sdp: this.pc.localDescription!.sdp });
  }

  async handleAnswer(sdp: string): Promise<void> {
    await this.pc.setRemoteDescription({ type: "answer", sdp });
  }

  async addIce(candidate: string, sdpMid?: string, sdpMLineIndex?: number): Promise<void> {
    try {
      await this.pc.addIceCandidate(
        new RTCIceCandidate({ candidate, sdpMid, sdpMLineIndex }),
      );
    } catch {
      // Late/duplicate candidates are harmless to ignore.
    }
  }

  private wireChannel(dc: RTCDataChannel): void {
    dc.stateChanged.subscribe((state) => {
      if (state === "open") this.cb.onChannelOpen();
      else if (state === "closed") this.cb.onChannelClose();
    });

    dc.onMessage.subscribe((data) => {
      const receiptNow = this.cb.now();
      const msg = decodeDatagram(data as Buffer | string);
      if (!msg) return;
      if (msg.kind === KIND_INPUT) {
        this.cb.onInput(msg.samples, msg.tBase, receiptNow);
      } else if (msg.kind === KIND_PING) {
        // Echo the client's timestamp straight back for RTT measurement.
        try {
          dc.send(encodePong(msg.clientTime));
        } catch {
          /* channel may be mid-teardown */
        }
      }
    });
  }

  get channelOpen(): boolean {
    return this.dc?.readyState === "open";
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.dc?.close();
    } catch {
      /* ignore */
    }
    try {
      await this.pc.close();
    } catch {
      /* ignore */
    }
  }
}
