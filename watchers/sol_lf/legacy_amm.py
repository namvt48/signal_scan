"""Activity-only Raydium AMM v4 custody from a committed mainnet SwapBaseIn.

ABI: https://github.com/raydium-io/raydium-amm/tree/master/program/src
instruction.rs: AmmInstruction::pack (SHA-256 4e3009b2fcde…).
processor.rs: Processor::process_swap_base_in (SHA-256 31eed8ed2736…).
"""
from __future__ import annotations

AMM_V4 = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'
AUTHORITY = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1'  # PDA seed: b'amm authority'
SPL = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'


def _is_swap_base_in(data: object) -> bool:
    # Canonical pack: 0x09 || amount_in:u64le || minimum_amount_out:u64le.
    # Every such 17-byte vector has 23 base58 digits, with no leading zero.
    if not isinstance(data, str) or len(data) != 23:
        return False
    value = 0
    for char in data:
        digit = _ALPHABET.find(char)
        if digit < 0:
            return False
        value = value * 58 + digit
    return value >> 128 == 9


def swap_base_in_role(ix: dict, mint: str, keys: set, post: dict, slot: int) -> dict | None:
    """Return the target mint's activity role, never a launch, migration or closure.

    The caller supplies one committed instruction, its transaction's resolved keys,
    and decoder.balances(postTokenBalances, ordered_keys, mint) from that same
    successful receipt. The SPL mint need not itself appear in the message keys.
    """
    if ix.get('programId') != AMM_V4 or AMM_V4 not in keys or not _is_swap_base_in(ix.get('data')):
        return None
    a = ix.get('accounts')
    if (not isinstance(a, (list, tuple)) or len(a) not in (17, 18) or a[0] != SPL or a[2] != AUTHORITY
            or not all(isinstance(key, str) and key and key in keys for key in a)):
        return None
    # After open orders (3), only the 18-account form includes target orders (4).
    # These are the AMM's coin and pc vaults, not the separate market vault slots.
    i = 4 if len(a) == 17 else 5
    coin, pc, pool = a[i], a[i + 1], a[1]
    if len({pool, coin, pc, mint, AUTHORITY, SPL, AMM_V4}) != 7 or (coin in post) == (pc in post):
        return None  # Exactly one of the two distinct reserve accounts has this mint.
    side, vault = ('base', coin) if coin in post else ('quote', pc)
    amount, decimals, owner, token_program = post[vault]
    if owner != AUTHORITY or token_program != SPL:
        return None
    return dict(pool=pool, vault=vault, authority=owner, kind='raydium_amm_v4', program=AMM_V4,
                event='activity', instruction='swap_base_in', side=side, mint=mint, sourceVault=None,
                is_origin=False, is_migration=False, amount=amount, decimals=decimals, slot=slot)
