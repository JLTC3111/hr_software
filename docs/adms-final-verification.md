# ICUE HR · Xác minh trước pilot thiết bị · 10–11/12/2026

## A. Kết luận

**NOT READY.** Phần mềm đã qua kiểm thử local với PostgreSQL và PostgREST. Vercel production và GitHub `main` cùng ở `9473414e83d8bbe07b8ec6983926a3ddc961711b`. Các route `/iclock/*` của deployment đó trả SPA HTML. Preview được phê duyệt đã có bản `READY` với ADMS tắt và Supabase placeholder. Việc kích hoạt `adms-pilot.icue.vn` chờ DB thử nghiệm và IP egress tĩnh được duyệt. [Vercel Preview](https://vercel.com/jltc3111s-projects/hr-software/DbYq4LESFvMEJSwmbb3qks48i6Fv)

## B. Release gate matrix

| Gate | Trạng thái | Bằng chứng và hành động còn lại |
| --- | --- | --- |
| Migration Consistency | BLOCKED | Replay local và truy vấn catalog chỉ đọc đã được kiểm tra. Cần đối chiếu bản ghi history và định nghĩa live qua tài khoản Supabase được chỉ định. |
| Attendance Logic | PASS | 18 assertion của bản sửa forward và các ca concurrent approval/fill trên PostgreSQL. So sánh summary với quy tắc dùng chung của dashboard và report. Bộ Node kiểm tra báo cáo, export và performance scoring. |
| Historical Integrity | BLOCKED | Đã kiểm tra truy vấn dry run chỉ đọc với fixtures. Cần chạy trên nguồn production và đối chiếu bốn cặp nhân viên/tháng trong audit trước. |
| Security | BLOCKED | Hai REST endpoint summary production trả `401` / `42501` với `anon`. 25 bài REST role checks và kiểm tra quyền ADMS đạt trên PostgREST local. Cần xác nhận catalog production đầy đủ và các vai trò production bằng quyền được duyệt. |
| Deployment | FAIL | Production `READY`, Vite, Node.js project `24.x`, SHA khớp remote `main`. Bốn GET `/iclock/*` trả `200 text/html` có nội dung giống SPA. Preview `READY` có đủ bốn Node.js Functions và rewrite đã kiểm tra qua bộ biên dịch routing Vercel, với ADMS tắt. |
| ADMS API | BLOCKED | Bốn endpoint đúng giao thức qua HTTP/PostgREST local. Cần chạy handshake và ingest qua HTTPS với DB pilot đã cô lập. |
| Device Authentication | BLOCKED | Fixture từ chối serial lạ, token sai, token cũ sau rotation và thiết bị revoked. IP khác bị từ chối và trùng IP registry bị chặn. Cần kiểm tra IP thật từ Vercel bằng runner được phép và một nguồn bên ngoài. |
| Database Isolation | BLOCKED | Snapshot local của `time_entries`, `time_tracking_summary`, `leave_requests`, `overtime_logs` và `performance_reviews` giống hệt trước/sau test. Cần đối chiếu lại trên DB pilot đã chọn. |
| Data Integrity | PASS | Lưu raw/PIN/UTC, duplicate đồng thời, batch toàn vẹn, retry sau rollback, mất ACK, backlog và out-of-order đều có assertion PostgreSQL local. |
| Network | BLOCKED | URL Preview xác thực chain với client Node, dùng HTTP/1.1, TLS 1.2 và 1.3. Vercel Authentication trả `302` về `vercel.com` khi chưa đăng nhập. Cần nghiệm thu DNS/TLS, WAF và Deployment Protection tại `adms-pilot.icue.vn`. |
| Simulator | NOT TESTED | 14 bước qua HTTP/PostgREST local. Suite HTTPS cần hostname và DB pilot khả dụng. |
| Recovery | BLOCKED | Đã phục hồi dump schema ADMS sang DB mới và kiểm tra dữ liệu, ACL, unique constraint. Thu hồi `EXECUTE` dừng ingest và bật lại nhận retry an toàn ở local. Cần backup/PITR production cùng diễn tập dừng và rollback trên Preview đã kích hoạt. |
| Documentation | PASS | Runbook bao gồm cấu hình, phân quyền, checklist, tiêu chí dừng và rollback. [Hardware pilot runbook](adms-pilot.md#e-hardware-pilot-runbook) |

## C. Production và đối soát

### Migration history và ACL

Bằng chứng người dùng cung cấp ngày 10/12 xác nhận `trigger_update_summary`, trigger nghỉ phép, tính qua tháng, xóa generated attendance đủ điều kiện, advisory lock, scoped read, customer boundary và các đối tượng ADMS. Tại mốc đó `devices`, `attendance_events` và `receipts` có 0 dòng. Truy vấn REST độc lập xác nhận quyền `anon` trên hai nguồn summary bị từ chối. Deployment `9473414` đã bỏ thao tác xóa summary trực tiếp trong `deleteEmployee`. Bài kiểm thử admin xóa nhân viên kiểm tra FK cascade trên bản replay catalog production.

| Migration của repository | Đánh giá theo bằng chứng hiện có | Kiểm tra cần thiết trước khi ghi nhận |
| --- | --- | --- |
| `20260922065611` | Baseline dựng lại catalog để replay local. | Kiểm tra lịch sử gốc và phạm vi đối tượng dùng chung theo runbook database HR. |
| `20260922065623`, `20261008045859` | Đợt hardening rộng hơn quyền summary. Tình trạng từng đối tượng live còn mở. | So sánh các nhóm policy, hàm, Storage/recruitment và dữ liệu được sửa bởi từng migration. |
| `20260925093907` | Phần logic tính nghỉ phép đã có bản forward tháng 12. | Cần bằng chứng riêng cho backfill tháng 9 trong trường hợp đối chiếu version tháng 9. |
| `20260926130934`, `20260928114016`, `20261106164826` | Có file local. Version và hiệu lực live chưa được đối chiếu trong lượt này. | Kiểm tra `time_entries_scoped_select`, constraints và trigger dịch, đối tượng/password recovery tương ứng. |
| `20261118153302` | Người dùng ghi nhận mốc history mới nhất 18/11/2026. | Đọc version chính xác và so sánh `create_bulk_time_entries` cùng các điều kiện đủ để fill. |
| `20261125101144` | Code frontend đã có trên `main`. Mốc history người dùng cung cấp sớm hơn migration này. | Đối chiếu validation, status RPC, broadcast trigger và private Realtime policy. |
| `20261208040028` | Hiệu lực ACL summary được quan sát. History hiện chưa được đối chiếu. | So hash wrapper/refresh, ACL hàm cũ, policy và security invoker view. |
| `20261208040151` | Catalog do người dùng xác minh có logic forward. History hiện chưa được đối chiếu. | So calculator, recompute, trigger, guard và quyền trước khi ghi nhận version. |
| `20261209031148` | Có schema, bảng, RPC và constraints theo xác minh của người dùng. | So toàn bộ cột, defaults, constraints, indexes, quyền, RLS và định nghĩa RPC. |

Phiên Supabase được chỉ định cho đợt kiểm tra chưa có trong connector hoặc CLI. Khi có phiên đúng, lấy history bằng truy vấn `SELECT version, to_jsonb(m)->>'name' AS name FROM supabase_migrations.schema_migrations m ORDER BY version`. Chạy truy vấn catalog qua `supabase db query --remote=<production-ref> --read-only --file supabase/maintenance/verify_hr_adms_catalog.sql`. Tạo chuẩn local bằng `HR_VERIFY_CATALOG_FILE=<đường-dẫn-mới> npm run test:db` trên Docker kiểm thử. So `forwardCatalog` cho các bản vá trên catalog production đã lưu và `freshCatalog` cho replay đầy đủ. Tách các ACL và policy dùng chung khi so sánh. Dùng hash để tìm chênh lệch, sau đó đọc định nghĩa đối tượng lệch trước khi kết luận. [Truy vấn catalog](../supabase/maintenance/verify_hr_adms_catalog.sql)

Xuất snapshot history ra vị trí nội bộ trước bước rà soát. Với mỗi version, xác minh toàn bộ hiệu lực schema, quyền và backfill nếu migration có chỉnh dữ liệu. Sau duyệt riêng, chỉ dùng `supabase migration repair --status applied <version>` cho version đã xác nhận toàn bộ. Với version thiếu hoặc lệch, chuẩn bị migration forward chỉ chứa delta còn thiếu. Backfill, reconcile và repair history cần kế hoạch phê duyệt riêng trong dự án dùng chung. [Quy trình đối chiếu history](../supabase/README.md#migration-history-reconciliation)

### Đối soát 10–12/2025

Theo số liệu người dùng cung cấp, ba tháng có 20 summary, trong đó 16 dòng `total_hours=NULL` với số lượng lần lượt 5, 5 và 6. Truy vấn mới chạy đúng ba tháng, dùng calculator của migration forward và điều kiện nhận diện generated attendance từ repair script. Kết quả ghi giá trị hiện tại và dự kiến, số dòng generated đủ điều kiện, trường hợp thiếu summary, NULL tương thích với 0 giờ và NULL cần đối chiếu nguồn. Mã nhân viên trong báo cáo được thay bằng thứ tự trong lần truy vấn. [Dry run chỉ đọc](../supabase/maintenance/preview_historical_attendance_2025.sql)

Fixture local kiểm chứng ba trường hợp `NULL → 7,5 giờ`, `NULL` tương thích với 0 giờ, và `NULL` chưa có số liệu nguồn đủ để kết luận. Kết quả production và danh tính bốn cặp nhân viên/tháng lần trước vẫn cần đối chiếu nội bộ. Báo cáo và export hiện tính từ nguồn qua `summarizeAttendance`. Các luồng còn đọc summary lưu trữ có thể hiển thị số cũ. Chỉ đề xuất sửa đúng các dòng có bằng chứng, với ID, tháng, chỉ số trước/sau và digest của repair script. Giữ các báo cáo đã lưu và điểm đã duyệt theo quy trình hiện hành.

## D. Pilot và hiệu năng

- Qua loopback HTTP và PostgREST, 24 poll liên tiếp mỗi lần dùng 1 RPC, 1 lần cập nhật row `devices`, 0 ghi `attendance_events` và 0 ghi `receipts`. `last_seen_at` giữ nguyên trong cửa sổ 5 phút. Body RPC 16 B và body ADMS 2 B. Lần đo local cuối cho p50 3,7 ms và p95 7,4 ms.
- Với `Delay=60`, 1/5/10 thiết bị có khoảng 43.200/216.000/432.000 invocation và RPC mỗi 30 ngày. Tổng payload response PostgREST riêng từ polling theo mẫu 16 B là khoảng 0,69/3,46/6,91 MB trước header và overhead. Latency hosted, compute, egress tính phí và Log Query cần đo trên Preview. Rate limit dùng row registry, vì vậy vẫn hiệu lực qua nhiều instance và phản ánh thu hồi ngay ở request tiếp theo.
- `pilot_ip` duy nhất bảo vệ ranh giới thiết bị trong pilot một máy. Hai máy sau cùng NAT dùng IP egress khác nhau hoặc cơ chế xác thực riêng từng thiết bị đã được xác minh bằng firmware. Giữ unique constraint trong profile dùng IP hiện tại.

## E. Thay đổi và cấu hình cần thiết

- `scripts/adms-simulator.mjs` kiểm tra lần upload đầu trước khi bỏ ACK, thử thêm giới hạn byte, bảng sinh trắc học và probe `403/429/503`. Các alias production cố định bị chặn và token simulator chỉ dùng ở loopback.
- `scripts/test-hr-database.mjs`, `tests/helpers/admsRest.js`, `tests/admsProtocol.test.js` kiểm tra rotation, thu hồi RPC, restore local, chi phí polling và dry run. Hai truy vấn mới nằm trong `supabase/maintenance/`.
- Bản xác minh dùng migration ADMS `20261209031148` hiện có. `npm test` chạy 405 bài. Type checking `api/adms` và `server/adms` đạt. Lint toàn repository có cùng 1 lỗi `formatDate` tại `src/components/reports.jsx:61` và 24 cảnh báo như baseline. Artifact SPA đã được kiểm tra dành riêng cho frontend và Vercel vẫn ghi nhận deployment production `READY`.
- Preview đầu tiên thiếu module email recovery do gói CLI staging chưa đưa vào file import ngoài `src/`. Gói bổ sung đúng module đã lên `READY`; `vercel inspect` liệt kê cả bốn function tại `iad1`. Bundle staging dùng Supabase placeholder và không chứa origin Supabase production. Vercel báo 1 phút 45 giây build và 6 CPU-phút tính cho deployment Preview này. [Bản Preview đã xác minh](https://vercel.com/jltc3111s-projects/hr-software/DbYq4LESFvMEJSwmbb3qks48i6Fv)
- Việc sửa lịch sử, thay đổi migration history, áp dụng production migration và phát hành production cần duyệt riêng. Thao tác thử nghiệm Preview dùng scope hostname pilot. Vercel CLI ghi nhận 0 custom rules đang hoạt động ở thời điểm kiểm tra. Giữ system protections của Vercel và hạn chế rule mới theo hostname. [Vercel WAF custom rules](https://vercel.com/docs/vercel-firewall/vercel-waf/custom-rules)

## F. Kết nối máy đầu tiên sau khi qua các gate

1. Dùng `adms-pilot.icue.vn` ở cổng **443** sau khi hostname đó được gắn vào Preview và đã được xác minh DNS, HTTPS và truy cập từ IP nguồn đã duyệt. Dùng Supabase pilot riêng cho `ADMS_SUPABASE_URL` và cấu hình Vite của Preview.
2. Kiểm tra chỉ IP egress của pilot đi qua WAF, bao gồm URL `/api/adms/*` đi trực tiếp. Đặt `ADMS_MODE=pilot`, `ADMS_PILOT_HOST=adms-pilot.icue.vn`, `ADMS_PILOT_IPS` và server key của Supabase pilot. Xác nhận Deployment Protection cho firmware qua được trên hostname pilot. [Deployment Protection](https://vercel.com/docs/deployment-protection)
3. Đăng ký đúng serial và `pilot_ip` ở DB pilot, rồi bật thiết bị. Chọn **Attendance PUSH / ADMS**, nhập hostname và port, bật HTTPS và đặt giờ Việt Nam. Giữ polling 60 giây và `echo_attlog_stamp=false` cho lượt đầu.
4. Kiểm tra handshake và một lượt chấm bằng PIN/thẻ thử, đối chiếu `OK: <count>`, raw row, giờ Việt Nam và UTC. Ngắt mạng, tạo thêm lượt, nối lại và xác minh backlog cùng receipt. Dùng checklist để thử restart, replays, 413 và thu hồi quyền. [Thao tác chi tiết và lệnh simulator](adms-pilot.md#e-hardware-pilot-runbook)
5. Dừng khẩn cấp ở WAF theo hostname hoặc thu hồi `EXECUTE` trên RPC của DB pilot. Sau đó tắt feature flag và quay về Preview đã kiểm tra. Giữ raw events và receipts. Kiểm tra backup/PITR qua `supabase backups list --remote=<ref>` và diễn tập khôi phục trong DB riêng. [Supabase backup và restore](https://supabase.com/docs/guides/platform/backups)

## G. Còn phụ thuộc thiết bị vật lý

Xác nhận SKU/firmware đúng, custom hostname, Attendance PUSH, TLS 1.2 hoặc 1.3, SNI và chain chứng chỉ. Kiểm tra cơ chế xác thực thiết bị nếu firmware hỗ trợ, dạng `ATTLOG` thực tế, giới hạn batch, ACK, polling và truyền bù offline sau mất ACK hoặc restart. Hồ sơ kết nối thiết bị thật còn chờ pilot. [Thông số ZKTeco](https://zkteco.com/en/SenseFPSeries/SenseFP_M2_SenseFace_M2F_LR)
