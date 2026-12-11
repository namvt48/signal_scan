class ProviderError(Exception):
    """Safe to persist: reason contains a protocol/error code, never a URL."""

    def __init__(self, reason: str, retry_after: int = 0, status: int | None = None):
        super().__init__(reason)
        self.retry_after = retry_after
        self.status = status

    @property
    def is_slot_unavailable(self) -> bool:
        """An unavailable block on this node, not an endpoint-wide failure."""
        return not self.retry_after and self.status is None and str(self) in {
            'rpc_-32001', 'rpc_-32004', 'rpc_-32007', 'rpc_-32009',
        }
