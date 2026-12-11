import asyncio
import json
import os
import sys
import time
import urllib.request
import websockets

DURATION_SECONDS = 1800  # 30 minutes
WS_URL = 'ws://127.0.0.1:3011/api/v1/ws'
DASHBOARD_URL = 'http://127.0.0.1:3001/api/signals/page?view=dashboard&allFactors=0&offset=0&limit=60'
EVENTS_PATH = '/opt/wallet-watch/events.jsonl'
OUTPUT_JSON = '/tmp/measure_30m_data.json'
OUTPUT_REPORT = '/tmp/measure_30m_report.txt'

trades_by_key = {}
completed_records = []
dashboard_poll_times = []
last_poll_finished_at = 0

async def ws_listener(stop_event):
    while not stop_event.is_set():
        try:
            async with websockets.connect(WS_URL, ping_interval=20, ping_timeout=20) as ws:
                ready_raw = await ws.recv()
                print(f"[{time.strftime('%X')}] [WS Connected] {ready_raw}", flush=True)
                while not stop_event.is_set():
                    try:
                        msg = await asyncio.wait_for(ws.recv(), timeout=5.0)
                    except asyncio.TimeoutError:
                        continue
                    t_recv = time.time() * 1000
                    data = json.loads(msg)
                    if data.get('type') == 'inflow':
                        alert = data.get('data', {})
                        ca = alert.get('ca')
                        resp_at = alert.get('responseAt')  # Solana blockTime in ms
                        snap = alert.get('snapshot', {})
                        captured_at = snap.get('capturedAt')  # API DB insertion time in ms
                        val = alert.get('valuation', {})
                        amount = val.get('amountUsd', 0) if isinstance(val, dict) else 0

                        key = f"{ca}:{resp_at}"
                        rec = trades_by_key.setdefault(key, {
                            'tx': None,
                            'ca': ca,
                            'wallet': alert.get('address'),
                            'amount_usd': amount,
                            'ts_block_ms': resp_at,
                            't_watcher_ms': None,
                            't_db_ms': captured_at,
                            't_ws_ms': t_recv,
                            't_dashboard_ms': None,
                        })
                        rec['t_ws_ms'] = t_recv
                        if not rec['t_db_ms'] and captured_at:
                            rec['t_db_ms'] = captured_at
                        if not rec['amount_usd'] and amount:
                            rec['amount_usd'] = amount
                        
                        d_block_ws = (t_recv - resp_at) / 1000.0 if resp_at else 0
                        d_db_ws = (t_recv - captured_at) / 1000.0 if captured_at else 0
                        d_block_db = (captured_at - resp_at) / 1000.0 if (captured_at and resp_at) else 0
                        print(f"[{time.strftime('%X')}] [WS Inflow] CA: {ca[:8]}... | ${amount:,.1f} | Block->DB: {d_block_db:.2f}s | DB->WS: {d_db_ws:.3f}s | Block->WS: {d_block_ws:.2f}s", flush=True)
        except Exception as e:
            if not stop_event.is_set():
                print(f"[{time.strftime('%X')}] [WS Connection Error]: {e}, reconnecting in 2s...", flush=True)
                await asyncio.sleep(2)

async def tail_events(stop_event):
    if not os.path.exists(EVENTS_PATH):
        print(f"[Tail] Error: {EVENTS_PATH} does not exist", flush=True)
        return
    with open(EVENTS_PATH, 'r') as f:
        f.seek(0, 2)
        while not stop_event.is_set():
            line = f.readline()
            if not line:
                await asyncio.sleep(0.05)
                continue
            t_seen = time.time() * 1000
            try:
                e = json.loads(line)
                side = e.get('side')
                if side != 'BUY':
                    continue
                block_ts = e.get('ts_epoch_ms')
                sig = e.get('sig')
                ca = e.get('mint')
                wallet = e.get('wallet')
                quote_usd = e.get('quote_usd', 0)
                
                key = f"{ca}:{block_ts}"
                rec = trades_by_key.setdefault(key, {
                    'tx': sig,
                    'ca': ca,
                    'wallet': wallet,
                    'amount_usd': quote_usd,
                    'ts_block_ms': block_ts,
                    't_watcher_ms': t_seen,
                    't_db_ms': None,
                    't_ws_ms': None,
                    't_dashboard_ms': None,
                })
                rec['tx'] = sig
                rec['t_watcher_ms'] = t_seen
                if not rec['wallet'] and wallet:
                    rec['wallet'] = wallet
                if not rec['amount_usd'] and quote_usd:
                    rec['amount_usd'] = quote_usd
                    
                d_block_watch = (t_seen - block_ts) / 1000.0 if block_ts else 0
                print(f"[{time.strftime('%X')}] [Watcher BUY] TX: {sig[:8]}... | CA: {ca[:8]}... | Block->Watcher: {d_block_watch:.2f}s", flush=True)
            except Exception as ex:
                pass

async def dashboard_poller(stop_event):
    global last_poll_finished_at
    while not stop_event.is_set():
        t_poll_start = time.time() * 1000
        req_dur = 0
        try:
            req = urllib.request.Request(DASHBOARD_URL, headers={'Authorization': 'Bearer local'})
            with urllib.request.urlopen(req, timeout=15) as resp:
                resp.read()
            t_poll_end = time.time() * 1000
            req_dur = t_poll_end - t_poll_start
            dashboard_poll_times.append(req_dur)
            last_poll_finished_at = t_poll_end

            for k, rec in trades_by_key.items():
                if rec.get('t_dashboard_ms') is None:
                    t_arrive = rec.get('t_db_ms') or rec.get('t_ws_ms') or rec.get('t_watcher_ms')
                    if t_arrive and t_arrive <= t_poll_end:
                        rec['t_dashboard_ms'] = t_poll_end
                        rec['poll_dur_ms'] = req_dur
                        d_block_dash = (t_poll_end - rec['ts_block_ms']) / 1000.0 if rec.get('ts_block_ms') else 0
                        print(f"[{time.strftime('%X')}] [Dashboard Updated] CA: {rec['ca'][:8]}... | Block->Dash: {d_block_dash:.2f}s (Poll took {req_dur:.0f}ms)", flush=True)

        except Exception as e:
            print(f"[{time.strftime('%X')}] [Dashboard Poll Error]: {e}", flush=True)

        elapsed = (time.time() * 1000 - t_poll_start) / 1000.0
        sleep_time = max(1.0, 30.0 - elapsed)
        try:
            await asyncio.sleep(sleep_time)
        except asyncio.CancelledError:
            break

def calculate_stats(values):
    if not values:
        return {'count': 0, 'min': 0, 'max': 0, 'avg': 0, 'median': 0, 'p90': 0, 'p95': 0}
    vals = sorted(values)
    n = len(vals)
    return {
        'count': n,
        'min': vals[0],
        'max': vals[-1],
        'avg': sum(vals) / n,
        'median': vals[n // 2],
        'p90': vals[int(n * 0.9)],
        'p95': vals[int(n * 0.95)],
    }

async def periodic_status(stop_event, start_time):
    while not stop_event.is_set():
        await asyncio.sleep(300)
        elapsed_min = (time.time() - start_time) / 60.0
        count = len(trades_by_key)
        valid = [r for r in trades_by_key.values() if r.get('t_ws_ms') and r.get('ts_block_ms')]
        d_ws = [(r['t_ws_ms'] - r['ts_block_ms']) / 1000.0 for r in valid]
        avg_ws = (sum(d_ws) / len(d_ws)) if d_ws else 0
        print(f"\n--- [STATUS {elapsed_min:.1f}m / 30m] Total BUY trades: {count} | Measured WS: {len(valid)} | Avg Block->WS: {avg_ws:.2f}s ---\n", flush=True)

async def main():
    print("==================================================", flush=True)
    print(" Starting 30-Minute Latency Benchmark", flush=True)
    print(f" Start time: {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime())}", flush=True)
    print(f" Duration: {DURATION_SECONDS} seconds (30 minutes)", flush=True)
    print("==================================================", flush=True)

    start_time = time.time()
    stop_event = asyncio.Event()

    tasks = [
        asyncio.create_task(ws_listener(stop_event)),
        asyncio.create_task(tail_events(stop_event)),
        asyncio.create_task(dashboard_poller(stop_event)),
        asyncio.create_task(periodic_status(stop_event, start_time)),
    ]

    try:
        await asyncio.sleep(DURATION_SECONDS)
    except asyncio.CancelledError:
        pass
    finally:
        stop_event.set()
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    end_time = time.time()
    print(f"\nBenchmark finished at {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime())}. Generating report...", flush=True)

    all_records = list(trades_by_key.values())
    
    processed = []
    for r in all_records:
        ts_block = r.get('ts_block_ms')
        if not ts_block:
            continue
        
        t_watcher = r.get('t_watcher_ms')
        t_db = r.get('t_db_ms')
        t_ws = r.get('t_ws_ms')
        t_dash = r.get('t_dashboard_ms')

        d_block_watch = ((t_watcher - ts_block) / 1000.0) if t_watcher else None
        d_block_db = ((t_db - ts_block) / 1000.0) if t_db else None
        d_db_ws = ((t_ws - t_db) / 1000.0) if (t_ws and t_db) else None
        d_block_ws = ((t_ws - ts_block) / 1000.0) if t_ws else None
        d_block_dash = ((t_dash - ts_block) / 1000.0) if t_dash else None
        d_ws_to_dash = ((t_dash - t_ws) / 1000.0) if (t_dash and t_ws) else None

        item = {
            **r,
            'd_block_watch_s': d_block_watch,
            'd_block_db_s': d_block_db,
            'd_db_ws_s': d_db_ws,
            'd_block_ws_s': d_block_ws,
            'd_block_dash_s': d_block_dash,
            'd_ws_to_dash_s': d_ws_to_dash,
        }
        processed.append(item)

    with open(OUTPUT_JSON, 'w') as f:
        json.dump(processed, f, indent=2)
    print(f"Saved {len(processed)} trade records to {OUTPUT_JSON}", flush=True)

    s_block_watch = calculate_stats([p['d_block_watch_s'] for p in processed if p['d_block_watch_s'] is not None])
    s_block_db = calculate_stats([p['d_block_db_s'] for p in processed if p['d_block_db_s'] is not None])
    s_db_ws = calculate_stats([p['d_db_ws_s'] for p in processed if p['d_db_ws_s'] is not None])
    s_block_ws = calculate_stats([p['d_block_ws_s'] for p in processed if p['d_block_ws_s'] is not None])
    s_block_dash = calculate_stats([p['d_block_dash_s'] for p in processed if p['d_block_dash_s'] is not None])
    s_ws_to_dash = calculate_stats([p['d_ws_to_dash_s'] for p in processed if p['d_ws_to_dash_s'] is not None])
    s_dash_poll = calculate_stats([d / 1000.0 for d in dashboard_poll_times])

    report = f"""
========================================================================================
             BÁO CÁO ĐO LƯỜNG ĐỘ TRỄ INFLOW THỰC TẾ TRONG 30 PHÚT
========================================================================================
- Thời gian bắt đầu: {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime(start_time))}
- Thời gian kết thúc: {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime(end_time))}
- Tổng thời gian chạy: {(end_time - start_time):.1f} giây (~30 phút)
- Tổng số giao dịch BUY bắt được: {len(processed)}
- Thời gian phản hồi trung bình của API /api/signals/page: {s_dash_poll['avg']:.2f}s (min: {s_dash_poll['min']:.2f}s, max: {s_dash_poll['max']:.2f}s)

----------------------------------------------------------------------------------------
1. TỔNG HỢP ĐỘ TRỄ (TỪ SOLANA BLOCK TIMESTAMP THỰC TẾ)
----------------------------------------------------------------------------------------
(Mốc chuẩn: Solana transaction blockTime UTC)

A. Block Time -> Watcher bắt được (Helius WS + getTransaction):
   - Mẫu đo: {s_block_watch['count']}
   - Trung bình (Avg):  {s_block_watch['avg']:.2f}s
   - Trung vị (Median): {s_block_watch['median']:.2f}s
   - Tối thiểu (Min):   {s_block_watch['min']:.2f}s
   - Tối đa (Max):       {s_block_watch['max']:.2f}s
   - Phân vị 90 (P90):  {s_block_watch['p90']:.2f}s
   - Phân vị 95 (P95):  {s_block_watch['p95']:.2f}s

B. Block Time -> API DB Ingest (Lưu vào SQLite alert_metric_observations):
   - Mẫu đo: {s_block_db['count']}
   - Trung bình (Avg):  {s_block_db['avg']:.2f}s
   - Trung vị (Median): {s_block_db['median']:.2f}s
   - Tối thiểu (Min):   {s_block_db['min']:.2f}s
   - Tối đa (Max):       {s_block_db['max']:.2f}s
   - Phân vị 90 (P90):  {s_block_db['p90']:.2f}s
   - Phân vị 95 (P95):  {s_block_db['p95']:.2f}s

C. DB Ingest -> WebSocket API Stream (Internal poller 500ms):
   - Mẫu đo: {s_db_ws['count']}
   - Trung bình (Avg):  {s_db_ws['avg']:.3f}s
   - Trung vị (Median): {s_db_ws['median']:.3f}s
   - Tối thiểu (Min):   {s_db_ws['min']:.3f}s
   - Tối đa (Max):       {s_db_ws['max']:.3f}s

D. Block Time -> WEBSOCKET API STREAM (Tổng độ trễ ra WebSocket client):
   - Mẫu đo: {s_block_ws['count']}
   - Trung bình (Avg):  {s_block_ws['avg']:.2f}s
   - Trung vị (Median): {s_block_ws['median']:.2f}s
   - Tối thiểu (Min):   {s_block_ws['min']:.2f}s
   - Tối đa (Max):       {s_block_ws['max']:.2f}s
   - Phân vị 90 (P90):  {s_block_ws['p90']:.2f}s
   - Phân vị 95 (P95):  {s_block_ws['p95']:.2f}s

E. Block Time -> DASHBOARD HIỂN THỊ (Frontend Polling 30s + Query DB 3s):
   - Mẫu đo: {s_block_dash['count']}
   - Trung bình (Avg):  {s_block_dash['avg']:.2f}s
   - Trung vị (Median): {s_block_dash['median']:.2f}s
   - Tối thiểu (Min):   {s_block_dash['min']:.2f}s
   - Tối đa (Max):       {s_block_dash['max']:.2f}s
   - Phân vị 90 (P90):  {s_block_dash['p90']:.2f}s
   - Phân vị 95 (P95):  {s_block_dash['p95']:.2f}s

F. WebSocket API nhanh hơn Dashboard bao nhiêu lâu?
   - Trung bình: Nhanh hơn {s_ws_to_dash['avg']:.2f}s
   - Trung vị:   Nhanh hơn {s_ws_to_dash['median']:.2f}s
   - Chênh lệch lớn nhất: Nhanh hơn {s_ws_to_dash['max']:.2f}s
========================================================================================
"""
    print(report, flush=True)
    with open(OUTPUT_REPORT, 'w') as f:
        f.write(report)
    print(f"Report saved to {OUTPUT_REPORT}", flush=True)

if __name__ == '__main__':
    asyncio.run(main())
