"""Meteora mainnet IDL projections: fixed account indices only, no SDK needed.

Keys are Anchor instruction names (global:<name>); values are pool, authority,
(mint-side, mint, reserve) roles and event. Initializers alone never prove open.
"""

DBC = 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN'
DAMM_V2 = 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG'
DLMM = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'
METEORA_KINDS = {DBC: 'dbc', DAMM_V2: 'damm_v2', DLMM: 'dlmm'}

METEORA_RULES = {
    # dynamic_bonding_curve 0.2.2, IDL SHA-256 63035b9a4a04b6a7f8fb9f81778275049c129a70d6f8bf6e08866516cf3da4cc
    DBC: {
        ('initialize_virtual_pool_with_spl_token initialize_virtual_pool_with_token2022 '
         'initialize_virtual_pool_with_token2022_transfer_hook'):
            (5, 1, (('base', 3, 6), ('quote', 4, 7)), 'pool_create'),
        'swap swap2 swap2_with_transfer_hook': (2, 0, (('base', 7, 5), ('quote', 8, 6)), 'activity'),
    },
    # cp_amm 0.2.5, IDL SHA-256 a77ab0ebdb47e9f6805dc639cf2ef1b18daf196c08f8f2107ee4d3cc803a1c2e
    DAMM_V2: {
        'initialize_customizable_pool': (5, 4, (('a', 7, 9), ('b', 8, 10)), 'pool_create'),
        'initialize_pool': (6, 5, (('a', 8, 10), ('b', 9, 11)), 'pool_create'),
        'initialize_pool_with_dynamic_config': (7, 6, (('a', 9, 11), ('b', 10, 12)), 'pool_create'),
        'swap swap2': (1, 0, (('a', 6, 4), ('b', 7, 5)), 'activity'),
        'claim_position_fee remove_liquidity remove_all_liquidity':
            (1, 0, (('a', 7, 5), ('b', 8, 6)), 'activity'),
        # A deposit needs no signature by the vault owner. The deployed cp_amm IDL
        # fixes this PDA as pool_authority in the companion withdrawal/swap accounts.
        'add_liquidity': (0, 'HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC',
                          (('a', 6, 4), ('b', 7, 5)), 'activity'),
    },
    # lb_clmm 0.12.0, IDL SHA-256 045c0f4af044be046b6a14b350077e4242e8ac026b64a855803dab30fcdd8b35
    DLMM: {
        ('initialize_customizable_permissionless_lb_pair initialize_customizable_permissionless_lb_pair2 '
         'initialize_lb_pair initialize_lb_pair2'): (0, 0, (('x', 2, 4), ('y', 3, 5)), 'pool_create'),
        'initialize_permission_lb_pair': (1, 1, (('x', 3, 5), ('y', 4, 6)), 'pool_create'),
        'swap swap2 swap_exact_out swap_exact_out2 swap_with_price_impact swap_with_price_impact2':
            (0, 0, (('x', 6, 2), ('y', 7, 3)), 'activity'),
        'remove_liquidity_by_range2': (1, 1, (('x', 7, 5), ('y', 8, 6)), 'activity'),
        'claim_fee2': (0, 0, (('x', 7, 3), ('y', 8, 4)), 'activity'),
    },
}
