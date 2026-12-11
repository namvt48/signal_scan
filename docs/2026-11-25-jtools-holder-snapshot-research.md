# J Tools Holder Snapshot — nghiên cứu FW và LF

**Kết luận:** Dùng J Tools để kiểm tra **Fresh Wallet Supply (FW)** và phân bố holder hiện tại trên Solana. Không dùng để backfill **Low Float (LF)** lịch sử của Signal Scan. Hai endpoint web đã trả HTTP 200 từ backend không có phiên đăng nhập trên mẫu thử; đây không phải cam kết về quyền truy cập hay quota cho production.

## Phạm vi và dữ liệu

- [Holder Snapshot](https://j.tools/en/tools/token-snapshot) hỗ trợ mint Solana SPL và Token-2022, không hỗ trợ Base (ví dụ DSP).
- Scan số dư ở **thời điểm chạy**, gộp các token account theo owner, xếp hạng theo số dư. Chọn Top 100, 500, 1.000, 5.000 hoặc 10.000. Mint lớn có thể trả `partial: true`; danh sách khi đó có thể thiếu cả holder lớn.
- [Tài liệu J Tools](https://docs.j.tools/tools/utilities/token-snapshot) ghi nhãn LP, CEX, burn và các lớp ví khác cho top 1.000; tuổi ví được bổ sung đến top 2.000. Scorecard hiển thị top 10 concentration, dev share, liquidity và FW supply. Excel xuất các dòng đang hiển thị, gồm địa chỉ, token amount, % supply, SOL/USDC, loại ví, nhãn và tuổi ví.
- UI yêu cầu kết nối ví để bấm **Run Snapshot**. Sau khi chạy, xem **Fresh wallet supply** trên scorecard ([video, 2:11](https://youtu.be/Bfp9iTQ-8as?t=131)). Theo tài liệu, scan giống nhau trong 10 phút có thể trả cache; fresh scan có hạn mức theo kết nối dùng chung với J Map. Dải Top 100–10.000 là độ sâu của **một mint**, không phải API batch nhiều CA.

## Endpoint quan sát được

| POST dưới `https://j.tools` | Payload và trường dùng |
|---|---|
| `/api/tools/token-snapshot` | `tokenMint`, `topHolders`, `rpcEndpoint`. Đọc `result.generatedAt`, `result.partial`, `result.holders[]` (`holderAddress`, `holderClass`, `tokenAmount`, `percentage`). |
| `/api/tools/token-snapshot/wallet-age` | `{ "addresses": [...] }`. UI chia 50 địa chỉ/request, tra đến 2.000 dòng đầu. Đọc `ages[address].firstTxMs`; response thử nghiệm cũng có `established`. |

Hai request đã thành công với `curl`, không gửi cookie, thông tin ví, token đăng nhập hay CSRF token. JavaScript trang có thể gửi `x-csrf-token` nếu có. Chưa tìm thấy API contract công khai hoặc batch nhiều CA. Không suy ra từ lần thử rằng backend luôn cho phép truy cập ẩn danh, chịu tải bulk hoặc được hỗ trợ lâu dài.

## Công thức FW của J Tools

Giao diện tự tính, không nhận một trường FW% có sẵn từ endpoint:

```text
FW% = tổng percentage của các dòng trả về thỏa:
  holderClass == "holder"
  firstTxMs có giá trị
  floor((nowMs - firstTxMs) / 86_400_000) <= 30
```

`percentage` tính theo **tổng supply token**, không chia cho số holder và không chuẩn hóa lại theo supply của tập được tra tuổi. Quy tắc làm tròn xuống tính cả tuổi từ 30 đến dưới 31 ngày. Dòng được gắn lớp LP, CEX, burn hoặc program không qua điều kiện `holder`; dòng thiếu `firstTxMs` không được cộng. Khi so sánh nguồn, lưu riêng tỷ lệ supply thiếu tuổi và cờ `established`; không tự diễn giải `firstTxMs = null` thành tuổi xác định. Kết quả phụ thuộc độ sâu, snapshot có thiếu không và mức bao phủ tuổi ví.

## Kết quả thử nghiệm backend

| Mẫu | Quan sát |
|---|---|
| `12LSST478VG2cbUHXfmn7yhZ5FYVEVSy98CLqooDpump` | Snapshot HTTP 200, **2,94 giây**, **5 holder**. Wallet-age HTTP 200, **1,18 giây**, 5 bản ghi; 2 có `firstTxMs`. |
| `5Xd2vr3oY2YDhBeozvsZQto3rLiMzWDDBLadkgQspump` | Snapshot `2026-11-25T03:39:48Z`, **465 holder**, `partial: false`; 447 dòng `holder`, 88 ví được tính fresh. **FW = 9,2951565% (~9,30%)**. Trong nhóm `holder`, 315 dòng không có `firstTxMs`, đều có `established: true`, chiếm **63,96% supply**. |
| BONK (`DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263`) | Một request snapshot không nhận được byte nào trước timeout **22 giây**; chưa xác định nguyên nhân. |

## So sánh với GMGN và Nansen

| Nguồn | Điều kiện Fresh và cách đọc |
|---|---|
| J Tools | Tuổi ví theo giao dịch đầu tiên, quy tắc 30 ngày ở trên; FW là tổng % supply của tập đạt điều kiện trong snapshot. |
| [GMGN](https://github.com/GMGNAI/gmgn-skills/blob/main/skills/gmgn-token/SKILL.md) | Tag `fresh_wallet` được mô tả là ví mới chưa có lịch sử trading; không thấy ngưỡng cụ thể. Tag này khác cờ `is_new`. Docs mô tả `stat.fresh_wallet_rate` là tỷ lệ ví trong tập holder, nhưng mẫu PONSKI trong [ghi chú probe](2026-09-28-fresh-wallet-provider-landscape.md#5-gmgn-field-semantics--verified-live-2026-09-28-token-agi) khớp **supply share** (6 ví giữ 6,33% supply; 6/203 ví chỉ là 2,96%). Chưa xác nhận khớp nhất quán trên mọi token. |
| [Nansen](https://academy.nansen.ai/articles/3874203-token-god-mode-101) | Chỉ số web mà Signal Scan từng đọc là `freshSupplyPct`, % supply do nhóm Fresh của Nansen nắm giữ. Chưa xác minh được ngưỡng tuổi/số giao dịch để gắn nhãn. API chính thức [`flow-intelligence`](https://docs.nansen.ai/api/token-god-mode/flow-intelligence) trả dòng tiền USD của nhóm Fresh, không phải FW supply %. |

Không bê ngưỡng FW 10% của Nansen sang J Tools hay GMGN. Nếu thử thay nguồn, lấy các snapshot cùng CA và gần nhau về thời gian, đo tỷ lệ đảo pass/fail quanh ngưỡng, đồng thời ghi nhận độ phủ tuổi ví. CA 9,30% ở trên chưa có bộ ba giá trị cùng mốc để đo độ lệch.

## LF: dùng được gì và không dùng được gì

Signal Scan lấy LF từ [Nansen Flows](https://docs.nansen.ai/api/token-god-mode/flows.md) với `label: exchange`: **tổng số token ở bucket có số dư exchange dương đầu tiên từ bucket deploy trở đi**. LF là số token, không phải % supply, liquidity USD hay market cap.

- J Tools có thể cho **ứng viên địa chỉ ví CEX/LP** và số dư hiện tại của chúng trên Solana. Nếu thử proxy, lưu riêng `CEX-only` và `CEX+LP`; chưa có bằng chứng một trong hai tập nhãn khớp nhóm `exchange` của Nansen. Các hàng chưa gắn nhãn và `partial: true` làm thiếu độ phủ.
- Snapshot hiện tại không có tham số lịch sử (slot/timestamp) được tài liệu hóa. Không lấy số dư hôm nay so trực tiếp với LF lúc ra mắt. Muốn kiểm tra proxy LF phải dựng số dư tại đúng mốc lịch sử từ dữ liệu on-chain và đo trên LF Nansen đã lưu. Snapshot có thể hỗ trợ thu thập ứng viên từ bây giờ, không tái tạo được mẫu quá khứ một mình.
- **Khuyến nghị:** dùng J Tools để kiểm tra thủ công holder và FW trên Solana; ưu tiên API chính thức nếu cần vận hành thường xuyên. Giữ Nansen làm mốc đối chiếu LF cho đến khi có dữ liệu lịch sử và độ lệch pass/fail được đo.

## Bật trên dashboard

- `JTOOLS_FW_MODE=off` (mặc định): không thu thập. `shadow`: lưu mẫu J Tools riêng ở backend, chưa đổi nguồn dashboard. `prefer`: dùng mẫu J Tools còn mới, đầy đủ holder và có ≤1% supply chưa phân loại được tuổi; nếu không đạt thì giữ GMGN.
- Đặt cùng mode ở market collector (gateway trong cấu hình shared market) và API dashboard. Mỗi mint được lên lịch refresh mặc định 3 giờ (`JTOOLS_FW_INTERVAL_MS`), nhưng collector chỉ bắt đầu tối đa một snapshot mỗi 5 phút trên toàn bộ watchlist: tối đa 36 lượt trong 3 giờ, trước khi tính timeout và cooldown.
- HTTP 429 từ snapshot hoặc wallet-age dừng scan J Tools cho mọi mint đến `Retry-After` (không sớm hơn slot 5 phút). Nếu không có header hợp lệ, chờ 30 phút cho lần 429 đầu rồi tăng gấp đôi tới tối đa 6 giờ; một lần scan thành công xóa chuỗi 429. Cooldown lưu trong market DB để restart không bỏ qua giới hạn.
- Dashboard giữ nguyên giao diện, bộ lọc và hợp đồng dữ liệu. Lịch sử hai nguồn lưu riêng; biểu đồ dùng nguyên chuỗi của nguồn đang được chọn. Không đổi Nansen score, LF, T100, alert hoặc public API. Xác nhận J Tools cho phép cách dùng và quota trước khi bật collector trên production.

## Bằng chứng

- [Mã JavaScript của Holder Snapshot dùng để đọc công thức](https://j.tools/_next/static/chunks/59879-f93ab56f26f3742c.js?dpl=dpl_AwSEXzpjoHscDUBcT7nnfFPEuzij) (bundle có thể thay sau khi J Tools deploy).
- Phản hồi thử nghiệm trong phiên: `local://jtools-anonymous-small-snapshot.json`, `local://jtools-anonymous-snapshot-ages.json`, `local://jtools-5Xd2-snapshot.json`, `local://jtools-5Xd2-ages.json`.
- Code Signal Scan: `server/src/poller.ts:752-783`, `server/src/snapshot.ts:101-123` (LF); `server/src/providers/nansen.ts:621-624` (FW web).
