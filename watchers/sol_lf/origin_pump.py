"""Pump create/create_v2 account bindings (pump-public-docs/idl/pump.json, 0.1.0)."""
from functools import lru_cache
from hashlib import sha256

from . import decoder as dec

ABC = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
T22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
MAY = 'MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e'
SYSTEM = '11111111111111111111111111111111'


class OriginUnknown(ValueError):
    """Inspected finalized evidence is insufficient. Never substitute an estimate."""

    def __init__(self, detail, reason='history_gap'):
        super().__init__(detail)
        self.reason = reason


def _bytes(s):
    value = 0
    for c in s:
        value = value * 58 + ABC.index(c)
    return bytes(len(s) - len(s.lstrip('1'))) + value.to_bytes((value.bit_length() + 7) // 8, 'big')


def _b58(b):
    value, out = int.from_bytes(b, 'big'), ''
    while value:
        value, digit = divmod(value, 58)
        out = ABC[digit] + out
    return '1' * (len(b) - len(b.lstrip(b'\0'))) + out


@lru_cache(512)
def _pda(program, *seeds):
    # Solana excludes every decompressible Edwards point (not just the prime subgroup).
    prime = (1 << 255) - 19
    d = -121665 * pow(121666, -1, prime) % prime
    pid = _bytes(program)
    for bump in reversed(range(256)):
        raw = sha256(b''.join(seeds) + bytes([bump]) + pid + b'ProgramDerivedAddress').digest()
        y = int.from_bytes(raw, 'little') & ((1 << 255) - 1)
        y2 = y * y % prime
        # Legendre(u / v) == Legendre(u * v). Solana's dalek reduces y mod p.
        if pow((y2 - 1) * (d * y2 + 1) % prime, (prime - 1) // 2, prime) == prime - 1:
            return _b58(raw)
    raise ValueError('no off-curve PDA')


def _flag(encoded):
    data = _bytes(encoded)
    cursor = 8
    for _ in range(3):  # Borsh name, symbol and uri, lengths in bytes not characters.
        if cursor + 4 > len(data):
            raise OriginUnknown('truncated Pump string length', 'unsupported_program')
        cursor += 4 + int.from_bytes(data[cursor:cursor + 4], 'little')
    cursor += 32  # creator public key; later extension fields follow the mode flag.
    if cursor >= len(data) or data[cursor] not in (0, 1):
        raise OriginUnknown('invalid Pump mode flag', 'unsupported_program')
    return bool(data[cursor])


def mode(ix, name, mint, token_program):
    accounts = ix['accounts']
    data = _bytes(mint) if 32 <= len(mint) <= 44 and all(c in ABC for c in mint) else b''
    if len(data) != 32:
        raise OriginUnknown('invalid Pump mint public key', 'unsupported_program')
    if name == 'create':
        valid = (len(accounts) >= 14 and accounts[8:11] == [SYSTEM, TOKEN, ATA]
                 and accounts[13] == dec.PUMP and token_program == TOKEN)
    else:
        valid = (name == 'create_v2' and len(accounts) >= 16 and accounts[6:10] == [SYSTEM, T22, ATA, MAY]
                 and accounts[15] == dec.PUMP and token_program == T22)
    if not valid:
        raise OriginUnknown('unsupported Pump launch account layout', 'unsupported_program')
    curve = _pda(dec.PUMP, b'bonding-curve', data)
    curve_ata = _pda(ATA, _bytes(curve), _bytes(token_program), data)
    if accounts[2:4] != [curve, curve_ata]:
        raise OriginUnknown('invalid Pump bonding curve or reserve ATA', 'unsupported_program')
    if name == 'create':
        return {'enabled': False, 'vault': None, 'authority': None, 'applicable': False}
    authority = _pda(MAY, b'sol-vault')
    vault = _pda(ATA, _bytes(authority), _bytes(T22), data)
    if accounts[11:14] != [authority, _pda(MAY, b'mayhem-state', data), vault] or vault == curve_ata:
        raise OriginUnknown('invalid Mayhem state, authority or vault', 'unsupported_program')
    return {'enabled': _flag(ix['data']), 'authority': authority, 'vault': vault,
            'applicable': True, 'mint': mint, 'tokenProgram': T22}


def open_after_transaction(msg, meta, mint):
    """An atomic buy can exhaust real reserves while the curve ATA is still funded."""
    open_curve = True
    for group in dec._traces(msg, meta):
        for i, (depth, ix) in enumerate(group):
            if ix.get('programId') != dec.PUMP or mint not in (ix.get('accounts') or ()):
                continue
            spec = dec.IX[dec.PUMP].get(dec._disc(ix.get('data', '')))
            if not spec:
                return False
            name = spec[0]
            if name in ('create', 'create_v2'):
                continue
            if not name.startswith(('buy', 'sell')) or not depth:
                return False
            open_curve = False
            for child_depth, child in group[i + 1:]:
                if child_depth is None or child_depth <= depth:
                    break
                if child_depth != depth + 1 or child.get('programId') != dec.PUMP:
                    continue
                data = child.get('data', '')
                # Anchor event-CPI tag, then Pump TradeEvent discriminator. Prefix
                # through real_token_reserves is unchanged by later appended fields.
                if dec._disc(data) != bytes.fromhex('e445a52e51cb9a1d'):
                    continue
                payload = _bytes(data)
                if (len(payload) >= 137 and payload[8:16] == bytes.fromhex('bddb7fd34ee661ee')
                        and payload[16:48] == _bytes(mint)):
                    open_curve = int.from_bytes(payload[129:137], 'little') > 0
    return open_curve
