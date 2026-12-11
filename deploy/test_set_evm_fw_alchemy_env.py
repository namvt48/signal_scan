import unittest

from deploy.set_evm_fw_alchemy_env import HOSTS, shadow_env


def pool(chain, host):
    return f'{chain}_RPC_URL=https://public.invalid,https://{host}.g.alchemy.com/v2/test-id'


class GatewayShadowEnvTests(unittest.TestCase):
    def setUp(self):
        self.source = '\n'.join(pool(chain, host) for chain, host in HOSTS.items())

    def test_preserves_unrelated_routes_existing_lower_cap_and_idempotence(self):
        current = '# private gateway\nBASE_RPC_URL=https://existing.invalid\nEVM_FW_ALCHEMY_DAILY_CU=123\n'
        new = shadow_env(self.source, current)
        self.assertIn('BASE_RPC_URL=https://existing.invalid\n', new)
        self.assertIn('EVM_FW_ALCHEMY_DAILY_CU=123\n', new)
        self.assertIn('EVM_FW_MODE=shadow\n', new)
        self.assertIn('EVM_FW_BASE_RPC_URL=https://base-mainnet.g.alchemy.com/v2/test-id\n', new)
        self.assertEqual(shadow_env(self.source, new), new)

    def test_wrong_chain_userinfo_injected_port_or_query_cannot_receive_key(self):
        for wrong in ['eth-mainnet.g.alchemy.com', 'base-mainnet.g.alchemy.com@foreign.invalid',
                      'base-mainnet.g.alchemy.com:8080', 'base-mainnet.g.alchemy.com.evil.invalid']:
            with self.subTest(wrong=wrong), self.assertRaisesRegex(ValueError, 'BASE'):
                shadow_env(self.source.replace('base-mainnet.g.alchemy.com', wrong), '')
        with self.assertRaisesRegex(ValueError, 'BASE'):
            shadow_env(self.source.replace('test-id', 'test-id?other=x'), '')
        with self.assertRaisesRegex(ValueError, 'EVM_FW_ALCHEMY_DAILY_CU'):
            shadow_env(self.source, 'EVM_FW_ALCHEMY_DAILY_CU=-1')
