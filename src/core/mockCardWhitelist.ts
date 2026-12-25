import {
  CARD_WL_BIND_WINDOW_MAX_SEC,
  CARD_WL_CMD_ADD,
  CARD_WL_CMD_CLEAR_ALL,
  CARD_WL_CMD_DEL_CARD,
  CARD_WL_CMD_DEL_INDEX,
  CARD_WL_DATA_MAX,
  CARD_WL_MAX_PER_TYPE,
  CARD_WL_REG_CMD_START,
  CARD_WL_REG_SLOTS_END,
  CARD_WL_REG_SLOTS_START,
  CARD_WL_REG_STATUS_LEN,
  CARD_WL_REG_STATUS_START,
  CARD_WL_REGS_PER_SLOT,
  CardWhitelistResult,
  CardWhitelistType,
  packCardDataToRegs,
  parseWhitelistCardInput,
  unpackRegsToCardBytes,
  type CardWhitelistResultValue,
} from './cardWhitelist';

export interface MockWhitelistHandledResult {
  handled: boolean;
  regs?: number[];
  exceptionCode?: number;
}

interface StoredCard {
  cardType: typeof CardWhitelistType.LOGICAL | typeof CardWhitelistType.UID;
  dataLen: number;
  rawBytes: Uint8Array;
}

function bytesEqual(a: Uint8Array, b: Uint8Array, len: number): boolean {
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 与固件 comm_card.c + registers.c 行为严格对齐的白名单卡模拟从机，
 * 供 Vitest 单测和前端 Mock 虚拟桩复用。
 */
export class MockCardWhitelistSlave {
  private logicalCards: StoredCard[] = [];
  private uidCards: StoredCard[] = [];
  private cardEnable = true;
  private bindEndMs = 0;
  private lastResult: CardWhitelistResultValue = CardWhitelistResult.IDLE;
  private revision = 0;
  private nowFn: () => number;

  constructor(options?: { nowFn?: () => number; seedDefaults?: boolean }) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    if (options?.seedDefaults) {
      this.seedDefaultCards();
    }
  }

  seedDefaultCards(): void {
    this.logicalCards = [];
    this.uidCards = [];
    const sampleLogical = parseWhitelistCardInput('6100000000000001', 'logical');
    const sampleUid = parseWhitelistCardInput('04A1B2C3', 'uid');
    this.logicalCards.push({
      cardType: CardWhitelistType.LOGICAL,
      dataLen: sampleLogical.dataLen,
      rawBytes: sampleLogical.rawBytes,
    });
    this.uidCards.push({
      cardType: CardWhitelistType.UID,
      dataLen: sampleUid.dataLen,
      rawBytes: sampleUid.rawBytes,
    });
    this.revision = 2;
    this.lastResult = CardWhitelistResult.IDLE;
  }

  setCardEnable(en: boolean): void {
    this.cardEnable = en;
  }

  getCardEnable(): boolean {
    return this.cardEnable;
  }

  onFactoryReset(): void {
    this.logicalCards = [];
    this.uidCards = [];
    this.cardEnable = true;
    this.bindEndMs = 0;
    this.lastResult = CardWhitelistResult.IDLE;
    this.revision = (this.revision + 1) & 0xffff;
  }

  private bindRemainingS(): number {
    if (this.bindEndMs <= 0) return 0;
    const diff = this.bindEndMs - this.nowFn();
    if (diff <= 0) {
      this.bindEndMs = 0;
      return 0;
    }
    return Math.min(CARD_WL_BIND_WINDOW_MAX_SEC, Math.ceil(diff / 1000));
  }

  private allCards(): StoredCard[] {
    return [...this.logicalCards, ...this.uidCards];
  }

  private getSlotRegs(slotIndex: number): number[] {
    const all = this.allCards();
    const card = all[slotIndex];
    if (!card) {
      return new Array<number>(CARD_WL_REGS_PER_SLOT).fill(0);
    }
    const meta = ((card.cardType & 0xff) << 8) | (card.dataLen & 0xff);
    return [meta, ...packCardDataToRegs(card.rawBytes)];
  }

  handleRead(addr: number, qty: number): MockWhitelistHandledResult {
    const end = addr + qty - 1;
    const statusEnd = CARD_WL_REG_STATUS_START + CARD_WL_REG_STATUS_LEN - 1;

    if (addr >= CARD_WL_REG_STATUS_START && end <= statusEnd) {
      const full = [
        this.cardEnable ? 1 : 0,
        this.bindRemainingS(),
        this.logicalCards.length + this.uidCards.length,
        this.logicalCards.length,
        this.uidCards.length,
        CARD_WL_MAX_PER_TYPE,
        this.lastResult,
        this.revision,
      ];
      const offset = addr - CARD_WL_REG_STATUS_START;
      return { handled: true, regs: full.slice(offset, offset + qty) };
    }

    if (addr >= CARD_WL_REG_SLOTS_START && end <= CARD_WL_REG_SLOTS_END) {
      const out: number[] = [];
      for (let a = addr; a <= end; a++) {
        const rel = a - CARD_WL_REG_SLOTS_START;
        const slot = Math.floor(rel / CARD_WL_REGS_PER_SLOT);
        const regOffset = rel % CARD_WL_REGS_PER_SLOT;
        out.push(this.getSlotRegs(slot)[regOffset] ?? 0);
      }
      return { handled: true, regs: out };
    }

    return { handled: false };
  }

  private validateLogical(raw: Uint8Array, len: number): boolean {
    if (len !== CARD_WL_DATA_MAX) return false;
    if (raw[0] !== 0x36 || raw[1] !== 0x31) return false;
    for (let i = 0; i < CARD_WL_DATA_MAX; i++) {
      if (raw[i] < 0x21 || raw[i] > 0x7e) return false;
    }
    return true;
  }

  private validateUid(raw: Uint8Array, len: number): boolean {
    if (len !== 4 && len !== 7 && len !== 10) return false;
    let nonZero = false;
    for (let i = 0; i < len; i++) {
      if (raw[i] !== 0) nonZero = true;
    }
    return nonZero;
  }

  handleWrite(addr: number, regs: number[]): MockWhitelistHandledResult {
    const qty = regs.length;
    const end = addr + qty - 1;
    const statusEnd = CARD_WL_REG_STATUS_START + CARD_WL_REG_STATUS_LEN - 1;
    const cmdEnd = CARD_WL_REG_CMD_START + 9;

    if (addr >= CARD_WL_REG_STATUS_START && end <= statusEnd) {
      const index = addr - CARD_WL_REG_STATUS_START;
      if (index > 1 || index + qty > 2) {
        return { handled: true, exceptionCode: 0x02 };
      }
      const touchEnable = index === 0;
      const touchWindow = index <= 1 && index + qty > 1;
      const enableVal = touchEnable ? regs[0] : 0;
      const windowVal = touchWindow ? regs[1 - index] : 0;
      if (touchEnable && enableVal > 1) {
        return { handled: true, exceptionCode: 0x03 };
      }
      if (touchWindow && windowVal > CARD_WL_BIND_WINDOW_MAX_SEC) {
        return { handled: true, exceptionCode: 0x03 };
      }
      if (touchWindow) {
        this.bindEndMs = windowVal === 0 ? 0 : this.nowFn() + windowVal * 1000;
      }
      if (touchEnable) {
        this.cardEnable = enableVal !== 0;
      }
      return { handled: true };
    }

    if (addr >= CARD_WL_REG_CMD_START && end <= cmdEnd) {
      if (addr !== CARD_WL_REG_CMD_START) {
        return { handled: true, exceptionCode: 0x02 };
      }
      const op = regs[0];
      if (op === CARD_WL_CMD_CLEAR_ALL) {
        if (qty !== 1 && qty !== 10) {
          this.lastResult = CardWhitelistResult.INVALID_FORMAT;
          return { handled: true, exceptionCode: 0x02 };
        }
        this.bindEndMs = 0;
        this.logicalCards = [];
        this.uidCards = [];
        this.revision = (this.revision + 1) & 0xffff;
        this.lastResult = CardWhitelistResult.OK;
        return { handled: true };
      }

      if (op === CARD_WL_CMD_DEL_INDEX) {
        if (qty !== 2 && qty !== 10) {
          this.lastResult = CardWhitelistResult.INVALID_FORMAT;
          return { handled: true, exceptionCode: 0x02 };
        }
        const slotIdx = regs[1];
        if (slotIdx < this.logicalCards.length) {
          this.logicalCards.splice(slotIdx, 1);
          this.revision = (this.revision + 1) & 0xffff;
          this.lastResult = CardWhitelistResult.OK;
          return { handled: true };
        }
        const uidIdx = slotIdx - this.logicalCards.length;
        if (uidIdx >= 0 && uidIdx < this.uidCards.length) {
          this.uidCards.splice(uidIdx, 1);
          this.revision = (this.revision + 1) & 0xffff;
          this.lastResult = CardWhitelistResult.OK;
          return { handled: true };
        }
        this.lastResult = CardWhitelistResult.NOT_FOUND;
        return { handled: true, exceptionCode: 0x03 };
      }

      if (op === CARD_WL_CMD_ADD || op === CARD_WL_CMD_DEL_CARD) {
        if (qty !== 10) {
          this.lastResult = CardWhitelistResult.INVALID_FORMAT;
          return { handled: true, exceptionCode: 0x02 };
        }
        const cardType = (regs[1] >>> 8) & 0xff;
        const dataLen = regs[1] & 0xff;
        const raw = unpackRegsToCardBytes(regs.slice(2, 10));
        if (dataLen > CARD_WL_DATA_MAX) {
          this.lastResult = CardWhitelistResult.INVALID_FORMAT;
          return { handled: true, exceptionCode: 0x03 };
        }
        for (let i = dataLen; i < CARD_WL_DATA_MAX; i++) {
          if (raw[i] !== 0) {
            this.lastResult = CardWhitelistResult.INVALID_FORMAT;
            return { handled: true, exceptionCode: 0x03 };
          }
        }

        if (op === CARD_WL_CMD_ADD) {
          if (cardType === CardWhitelistType.LOGICAL) {
            if (!this.validateLogical(raw, dataLen)) {
              this.lastResult = CardWhitelistResult.INVALID_FORMAT;
              return { handled: true, exceptionCode: 0x03 };
            }
            if (this.logicalCards.some((c) => bytesEqual(c.rawBytes, raw, CARD_WL_DATA_MAX))) {
              this.lastResult = CardWhitelistResult.ALREADY_EXISTS;
              return { handled: true, exceptionCode: 0x03 };
            }
            if (this.logicalCards.length >= CARD_WL_MAX_PER_TYPE) {
              this.lastResult = CardWhitelistResult.LIST_FULL;
              return { handled: true, exceptionCode: 0x03 };
            }
            this.logicalCards.push({ cardType: CardWhitelistType.LOGICAL, dataLen, rawBytes: raw });
            this.revision = (this.revision + 1) & 0xffff;
            this.lastResult = CardWhitelistResult.OK;
            return { handled: true };
          }
          if (cardType === CardWhitelistType.UID) {
            if (!this.validateUid(raw, dataLen)) {
              this.lastResult = CardWhitelistResult.INVALID_FORMAT;
              return { handled: true, exceptionCode: 0x03 };
            }
            if (
              this.uidCards.some(
                (c) => c.dataLen === dataLen && bytesEqual(c.rawBytes, raw, dataLen)
              )
            ) {
              this.lastResult = CardWhitelistResult.ALREADY_EXISTS;
              return { handled: true, exceptionCode: 0x03 };
            }
            if (this.uidCards.length >= CARD_WL_MAX_PER_TYPE) {
              this.lastResult = CardWhitelistResult.LIST_FULL;
              return { handled: true, exceptionCode: 0x03 };
            }
            this.uidCards.push({ cardType: CardWhitelistType.UID, dataLen, rawBytes: raw });
            this.revision = (this.revision + 1) & 0xffff;
            this.lastResult = CardWhitelistResult.OK;
            return { handled: true };
          }
          this.lastResult = CardWhitelistResult.INVALID_FORMAT;
          return { handled: true, exceptionCode: 0x03 };
        }

        // DEL_CARD
        if (cardType === CardWhitelistType.LOGICAL) {
          if (dataLen !== CARD_WL_DATA_MAX) {
            this.lastResult = CardWhitelistResult.INVALID_FORMAT;
            return { handled: true, exceptionCode: 0x03 };
          }
          const idx = this.logicalCards.findIndex((c) =>
            bytesEqual(c.rawBytes, raw, CARD_WL_DATA_MAX)
          );
          if (idx === -1) {
            this.lastResult = CardWhitelistResult.NOT_FOUND;
            return { handled: true, exceptionCode: 0x03 };
          }
          this.logicalCards.splice(idx, 1);
          this.revision = (this.revision + 1) & 0xffff;
          this.lastResult = CardWhitelistResult.OK;
          return { handled: true };
        }
        if (cardType === CardWhitelistType.UID) {
          if (dataLen !== 4 && dataLen !== 7 && dataLen !== 10) {
            this.lastResult = CardWhitelistResult.INVALID_FORMAT;
            return { handled: true, exceptionCode: 0x03 };
          }
          const idx = this.uidCards.findIndex(
            (c) => c.dataLen === dataLen && bytesEqual(c.rawBytes, raw, dataLen)
          );
          if (idx === -1) {
            this.lastResult = CardWhitelistResult.NOT_FOUND;
            return { handled: true, exceptionCode: 0x03 };
          }
          this.uidCards.splice(idx, 1);
          this.revision = (this.revision + 1) & 0xffff;
          this.lastResult = CardWhitelistResult.OK;
          return { handled: true };
        }
        this.lastResult = CardWhitelistResult.INVALID_FORMAT;
        return { handled: true, exceptionCode: 0x03 };
      }

      this.lastResult = CardWhitelistResult.INVALID_FORMAT;
      return { handled: true, exceptionCode: 0x03 };
    }

    return { handled: false };
  }
}
