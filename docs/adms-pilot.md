# ICUE HR · ZKTeco Attendance PUSH giai đoạn 2

## A. Tóm tắt

Backend đã được kiểm thử local qua HTTP, PostgREST và PostgreSQL. Simulator thực hiện handshake, polling, gửi và gửi lại `ATTLOG`. Kết quả lưu chỉ nằm trong schema riêng `adms_private`. Hostname được duyệt cho Preview là `adms-pilot.icue.vn`, port 443, chờ DB thử nghiệm, IP egress và cấu hình DNS/WAF. Xem kết quả xác minh và trạng thái từng release gate ngày 10–11/12/2026. [Báo cáo xác minh](adms-final-verification.md)

Kiểm tra chỉ đọc ngày 09/12/2026 cho thấy `hr.icue.vn` đang phục vụ commit `9473414e83d8bbe07b8ec6983926a3ddc961711b` ở trạng thái `READY`. Commit có hai migration sửa quyền đọc summary và giao dịch duyệt nghỉ phép. REST production từ vai trò `anon` trả `401` với SQLSTATE `42501` cho cả `time_tracking_summary` và `monthly_attendance_summary` khi truy vấn với `limit=0`. Trạng thái lịch sử migration production, trigger duyệt nghỉ phép, đối soát lịch sử và đợt hardening tổng quát vẫn cần xác nhận từ catalog production. Bộ regression local tái hiện snapshot production đã lưu và kiểm thử cả hai migration tháng 12.

## B. Kiến trúc và giao thức

Vercel định tuyến nội bộ từ `/iclock/*` đến bốn Node.js Functions trong `api/adms/`. `vercel.json` giữ fallback React Router cho đường dẫn ứng dụng và dành riêng hai prefix `/iclock` và `/api/adms` cho ADMS. `server/adms/protocol.js` xử lý giao thức và giới hạn đầu vào. `server/adms/handler.js` kiểm tra môi trường, nguồn, gửi RPC và chuyển kết quả thành HTTP plain text.

| Method | Đường dẫn | Đầu vào | HTTP 200 |
| --- | --- | --- | --- |
| GET | `/iclock/cdata` | `SN`, `options=all`, tùy chọn `pushver`, `language`, `pushcommkey` | Cấu hình nhiều dòng bắt đầu bằng `GET OPTION FROM: <SN>` |
| POST | `/iclock/cdata` | `SN`, `table=ATTLOG`, `Stamp` tùy chọn và các dòng dữ liệu phân cách bằng tab | `OK: <count>` sau commit |
| GET | `/iclock/getrequest` | `SN`, `INFO` tùy chọn theo SDK | `OK` |
| GET | `/iclock/ping` | `SN` | `OK` |
| POST | `/iclock/devicecmd` | `SN`, một hoặc nhiều dòng `ID=…&Return=…&CMD=…` | `OK` sau khi kiểm tra cú pháp và quyền thiết bị |

Phản hồi của handler có `Content-Type: text/plain; charset=utf-8` và `Cache-Control: private, no-store`. HTTP `400` áp dụng cho query hoặc payload sai cấu trúc, `403` cho thiết bị hoặc nguồn bị từ chối, `404` khi môi trường tắt ADMS, `405` kèm `Allow` cho method ngoài profile, `413` cho payload quá lớn, `415` cho định dạng hoặc encoding ngoài profile và `429` kèm `Retry-After` khi quá hạn mức. Lỗi ingest tạm thời trả `503`. Các lớp Vercel đứng trước function có thể trả status và body riêng.

Profile dùng Attendance PUSH 2.2.14 phần khởi tạo, heartbeat, `ATTLOG`, polling và reply command. Thiết bị có thể gửi protocol version trong `pushver` và firmware version trong trường đầu của `INFO`. Model và thông tin ownership lấy từ registry. `pushcommkey` được kiểm tra cú pháp và bỏ qua sau khi đọc query. Profile xác thực bằng cấu hình riêng mô tả bên dưới. Lệnh từ server luôn ở trạng thái idle. Command reply chỉ chấp nhận ba trường cơ bản và được xử lý xong trong request. [ZKTeco Attendance PUSH Communication Protocol, mục 7–12.](https://www.scribd.com/document/604032067/Attendance-PUSH-Communication-Protocol-20200325)

Mỗi dòng `ATTLOG` có PIN, timestamp, punch status, verification method, work code tùy chọn và tối đa hai trường reserved dạng số như trong SDK. Payload có tối đa 500 dòng và 64 KiB. Profile hỗ trợ LF, CRLF, UTF-8 hợp lệ, ASCII và BOM UTF-8 đầu payload. Các tham số GET và layout ATTLOG có whitelist. `TransFlag` chỉ bật `AttLog` và `PushOptionsFlag=0`. Whitelist table/route và layout loại các upload sinh trắc học, ảnh, hồ sơ đăng ký và operation log. Hai trường status và verify được lưu dưới dạng số nguyên gốc của firmware, cùng dòng wire gốc. [ZKTeco Attendance PUSH Communication Protocol, mục 7 và 11.](https://www.scribd.com/document/604032067/Attendance-PUSH-Communication-Protocol-20200325)

### Xác thực và phân quyền

- Local dùng token ngẫu nhiên 32 byte ở `X-ADMS-Token`, host và socket loopback. Registry chỉ lưu SHA-256 của token. Header này thuộc simulator. Mode local chỉ kết nối Data API loopback.
- Pilot kiểm tra HTTPS, hostname preview đã duyệt, địa chỉ từ `x-vercel-forwarded-for` và danh sách IP nguồn ở function. RPC đối chiếu IP chính xác với serial, thiết bị đang bật và chưa thu hồi. Mỗi IP chỉ gắn được với một thiết bị IP-only. Dành riêng egress cho thiết bị hoặc mạng thiết bị do ICUE kiểm soát. Mỗi registry row thuộc một `customer_ref` và `site_ref` do quản trị viên cấp. [Vercel Request Headers.](https://vercel.com/docs/headers/request-headers)
- Mỗi thiết bị có hạn mức cố định 120 request/phút, dùng chung giữa các instance và các endpoint. Chỉ request qua kiểm tra nguồn mới được xử lý sâu hơn. Upload bị từ chối lưu thông tin tổng hợp theo batch khi RPC còn hoạt động. Ứng dụng dùng status HTTP và receipt cho quan sát vận hành. PIN, body, token, query và phản hồi lỗi database chi tiết nằm ngoài application log.
- Pilot cần máy có IP egress dành riêng và WAF giới hạn nguồn. Binding theo mạng vẫn tin các máy có khả năng sử dụng egress đó. Giao thức profile này chưa có bằng chứng xác thực bằng nonce hoặc chữ ký từ firmware. Replay nguyên batch nhận lại ACK từ trạng thái đã commit, kể cả khi request gửi kèm stamp mới. Receipt lưu lần giao lại và trạng thái. Các request có nội dung mới từ một nguồn được phép vẫn thuộc ranh giới tin cậy của pilot.

### Migration, giao dịch và thời gian

[`20261209031148_adms_raw_ingestion.sql`](../supabase/migrations/20261209031148_adms_raw_ingestion.sql) tạo `adms_private.devices`, `adms_private.attendance_events`, `adms_private.receipts` và RPC `public.adms_exchange`. Schema riêng bật RLS, thu hồi quyền bảng/schema với `PUBLIC`, `anon`, `authenticated` và `service_role`. RPC `SECURITY DEFINER` có `search_path=''`, cấp `EXECUTE` cho `service_role` và kiểm tra role phiên PostgREST trước khi xử lý. PostgREST không cần expose schema `adms_private`. Key server chỉ dùng với dự án Supabase pilot. [Supabase, Securing your API.](https://supabase.com/docs/guides/api/securing-your-api)

- Batch hợp lệ được lưu theo giao dịch, cùng receipt và checkpoint. ACK đếm cả các dòng đã tồn tại để thiết bị có thể xác nhận batch gửi lại. Batch lỗi định dạng bị từ chối toàn bộ. Nếu đã có lỗi DB trong lúc insert, PostgreSQL rollback các event và checkpoint của batch. Receipt chỉ giữ SQLSTATE lỗi và số bản ghi dự kiến. Khi kết nối đến database lỗi trước lúc tạo receipt, dùng HTTP `503` làm tín hiệu retry.
- SDK profile chưa cung cấp ID ổn định riêng từng lượt chấm. Unique `(device_id, fingerprint)` khóa trùng tại database. Fingerprint dùng PIN, thời gian hiển thị trên thiết bị, status, verify, work code và hai cột reserved. Một lượt chấm khác cùng giây với toàn bộ trường giống hệt có thể bị gộp. Firmware thay đổi các giá trị wire giữa hai lần giao có thể làm thay đổi fingerprint. Đối chiếu cả hai tình huống trên máy thật.
- `Stamp` là thông tin batch tùy chọn dạng số tối đa 18 chữ số. Chỉ batch commit được ít nhất một event mới mới có thể tăng `committed_stamp`. Handshake mặc định trả `ATTLOGStamp=None`. Chỉ bật `echo_attlog_stamp` sau khi xác minh máy sử dụng stamp an toàn qua restart, lệch đồng hồ và backlog. SDK lưu ý stamp theo thời gian có thể dẫn đến bỏ sót dữ liệu khi giờ thiết bị thay đổi. [ZKTeco Attendance PUSH Communication Protocol, mục 7.](https://www.scribd.com/document/604032067/Attendance-PUSH-Communication-Protocol-20200325)
- Thiết bị giai đoạn này dùng `Asia/Ho_Chi_Minh`. Database giữ nguyên chuỗi thời gian gốc, diễn giải chuỗi theo múi giờ đã đăng ký để lưu UTC và ghi riêng thời điểm nhận tại DB. Event hơn 5 phút trong tương lai được gắn `clock_ahead`. Event cũ, đến sai thứ tự hoặc có PIN chưa biết vẫn được lưu nếu hợp lệ. Độ trễ của backlog tự nó chưa xác định được đồng hồ chạy chậm.

## C. Kiểm thử

| Kiểm thử | Kết quả |
| --- | --- |
| `npm test` | 405 bài, gồm 7 bài ADMS về giao thức, giới hạn nội dung, xác thực pilot và giới hạn đích simulator. Suite hiện có chạy cả auth, router, nhân viên, nghỉ phép, chấm công thủ công và sinh tự động, overtime, báo cáo và hiệu suất. |
| `npm run test:db` | Replay migration đầy đủ và catalog production đã lưu. 14 bước simulator chạy qua HTTP và PostgREST. Xác minh raw/UTC, PIN, giới hạn body, từ chối bảng sinh trắc học, quyền SQL/REST, rotation, ranh giới thiết bị/customer, rate limit đồng thời, trùng event, batch lỗi, retry sau rollback hoặc mất ACK, stamp, backup/restore schema ADMS và snapshot dữ liệu HR. |
| Lint và type checking | Lint phần thay đổi và TypeScript `checkJs` cho `api/adms` và `server/adms`. Lint toàn repo khớp baseline với 1 lỗi biến `formatDate` thừa tại `src/components/reports.jsx:61` và 24 cảnh báo. |
| Production build và routing | Đã chạy lệnh build của repository và kiểm tra `dist`. Có cảnh báo kích thước chunk trên 500 kB. Vercel CLI local biên dịch rewrite cho bốn endpoint và SPA fallback. Vercel Node builder đóng gói cả bốn function với Node.js 24. |

Các file kiểm thử mới là `tests/admsProtocol.test.js` và `tests/helpers/admsRest.js`. Suite database đi qua `scripts/test-hr-database.mjs` và dùng lại PostgREST từ `tests/helpers/attendanceRest.js`. Nó chỉ chạy trên container local `hr-audit-postgres-20260922` theo [hướng dẫn database HR](../supabase/README.md#fresh-environments).

Để tự chạy với một Supabase local đã áp dụng migration, bật một row registry cho serial `SIM-001` và lưu SHA-256 của token simulator ở `token_sha256`. Có thể tạo token và digest bằng `node:crypto` với `randomBytes(32).toString('hex')` và `createHash('sha256').update(token).digest('hex')`. Truyền token và key server qua biến môi trường của shell.

```sh
ADMS_MODE=local ADMS_SUPABASE_URL=http://127.0.0.1:54321 node scripts/adms-local.mjs
node scripts/adms-simulator.mjs
```

Server local dùng `127.0.0.1:4198` theo mặc định. `ADMS_LOCAL_PORT` đổi port. Simulator dùng `ADMS_SIM_URL`, `ADMS_SIM_SERIAL`, `ADMS_SIM_TOKEN`, `ADMS_SIM_POLL_SECONDS`, `ADMS_SIM_POLLS` và `ADMS_SIM_RECORDS_FILE` cho file mẫu dạng `ATTLOG`. Với hai thiết bị, đặt thêm `ADMS_SIM_SECOND_SERIAL` và `ADMS_SIM_SECOND_TOKEN`. Simulator gọi đích HTTPS ngoài loopback chỉ khi `ADMS_SIM_TEST_ORIGIN` trùng origin kiểm thử đã duyệt. Simulator chặn các hostname production cố định, từ chối redirect và giữ token trong loopback. Script kiểm thử database tự tạo credential và fixture tạm trong DB local.

## D. Hiệu năng và chi phí

Ước tính 30 ngày, thiết bị online 24/7. Mỗi ô là số lần gọi function **và** số RPC phát sinh riêng từ polling. Với một request polling hợp lệ, database kiểm tra và khóa row registry, rồi cập nhật bộ đếm rate limit. `last_seen_at` đổi tối đa mỗi 5 phút. Các request bị chặn ở WAF hoặc trước RPC giảm tải DB.

| `Delay` | 1 thiết bị | 5 thiết bị | 10 thiết bị |
| --- | ---: | ---: | ---: |
| 30 giây | 86.400 | 432.000 | 864.000 |
| 60 giây | 43.200 | 216.000 | 432.000 |
| 120 giây | 21.600 | 108.000 | 216.000 |

`Delay=60` là mặc định theo dải khuyến nghị của SDK. Đo 120 giây trên firmware thật trước khi chọn. `Realtime=1` bật push tức thời. `TransInterval=1` cấu hình kiểm tra upload định kỳ theo phút. Cộng mỗi handshake, heartbeat, command reply hoặc upload vào số function và RPC. Ví dụ 100 request upload và một handshake mỗi ngày mỗi thiết bị sẽ đưa mức 60 giây lên khoảng 46.230, 231.150 và 462.300 lần/tháng tương ứng. Gom backlog thành batch giảm số upload. Mỗi upload dùng một RPC và một lệnh `INSERT` theo tập, hoặc dùng lại batch đã commit. Phản hồi chỉ mang trạng thái và số đếm cần thiết. Receipt ghi metadata tổng hợp, và polling/ACK đi thẳng tới trạng thái hiện tại với `no-store`. [ZKTeco Attendance PUSH Communication Protocol, mục 7.](https://www.scribd.com/document/604032067/Attendance-PUSH-Communication-Protocol-20200325)

## E. Hardware pilot runbook

1. Xác nhận tên model trên tem, firmware và tùy chọn Attendance PUSH/ADMS với nhà cung cấp. ZKTeco liệt kê ADMS cho SenseFP M2 và SenseFace M2F-LR. Đối chiếu chính xác SKU địa phương bán dưới tên SenseFP M2-LR. Mục HTTPS/SSH backend của bảng thông số cần kiểm tra riêng với kết nối HTTPS đi ra của ADMS. [Thông số ZKTeco.](https://zkteco.com/en/SenseFPSeries/SenseFP_M2_SenseFace_M2F_LR)
2. Gắn `adms-pilot.icue.vn` vào đúng Preview sau khi đã có Supabase thử nghiệm và mạng có IP egress tĩnh dành riêng. Rule WAF chỉ khớp hostname này, từ chối nguồn ngoài allowlist trên toàn hostname, bao gồm `/iclock` và `/api/adms`. Áp dụng rate limit theo IP lên hai prefix nếu gói hiện tại hỗ trợ. Thử từ ngoài allowlist và thử cả đường dẫn function trực tiếp. Giữ các thiết lập bảo vệ của hostname HR. [Vercel WAF Custom Rules.](https://vercel.com/docs/vercel-firewall/vercel-waf/custom-rules)
3. Xác nhận thiết bị có thể đi qua Deployment Protection mà không cần browser login trên hostname pilot. Nếu cần ngoại lệ, áp dụng riêng cho preview domain pilot sau khi WAF bảo vệ toàn bộ domain đó. Tính năng ngoại lệ phụ thuộc gói Vercel. Dừng kích hoạt nếu vẫn gặp trang đăng nhập, redirect hoặc challenge mà firmware chưa xử lý. [Vercel Deployment Protection Exceptions.](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/deployment-protection-exceptions)
4. Trên thiết bị, vào phần Cloud Server/ADMS theo đúng firmware. Nhập hostname pilot, bật HTTPS và port 443, đặt giờ Việt Nam GMT+7 và kiểm tra DNS. Dùng `openssl s_client` với `-servername <pilot-host>` từ mạng pilot để đối chiếu chain. Kiểm tra trên máy thật rằng chứng chỉ được tin cậy, SNI chính xác và firmware nói được TLS 1.2 hoặc 1.3 qua HTTP/1.1. Dừng nếu máy chỉ có HTTP hoặc yêu cầu thay đổi TLS toàn website. [Vercel Encryption and TLS.](https://vercel.com/docs/cdn-security/encryption)
5. Tạo PIN hoặc thẻ thử tại chỗ, tắt chức năng upload ảnh/enrollment trên thiết bị nếu menu có tùy chọn. Quan sát handshake, polling/heartbeat và một lần chấm. Xác nhận serial được bind đúng IP, `OK: <count>` được chấp nhận, PIN có số 0 đầu và UTC đúng. Thử với setup độc lập khỏi ZKBio Time/ZKBio Zlink.
6. Ngắt mạng, chấm thêm bằng dữ liệu pilot, nối lại và xác nhận thiết bị tự gửi backlog, kể cả bản ghi đến sai thứ tự. Mô phỏng mất ACK và khởi động lại, so sánh count và receipt. Kiểm tra hai lượt giống nhau cùng giây, payload gần trần và phản ứng với `413`, `429`, `503`. Đo polling 30/60/120 giây và độ trễ push riêng. Kiểm tra heartbeat có được gửi hay không và xác nhận máy chỉ upload `ATTLOG`.
7. Lưu model/firmware, thời gian, status và số đếm đã lược dữ liệu nhận diện. Đọc count/metadata trong DB pilot để đối chiếu. Thu hồi quyền thiết bị rồi thử lại, với kỳ vọng `403` và số event giữ nguyên.

### Chạy simulator qua HTTPS trước khi gắn máy thật

Chạy từ IP egress đã duyệt. Đăng ký `SIM-PILOT` bằng IP đó trong DB pilot, chọn file ATTLOG giả lập chỉ khi cần thay fixture mặc định. Ghi nhận snapshot các bảng HR ở DB thử nghiệm cùng số thiết bị, event, receipt trước và sau.

```sh
export ADMS_SIM_URL=https://adms-pilot.icue.vn
export ADMS_SIM_TEST_ORIGIN=https://adms-pilot.icue.vn
export ADMS_SIM_SERIAL=SIM-PILOT
node scripts/adms-simulator.mjs
```

- Từ IP được phép, đổi serial sang một giá trị chưa đăng ký và chạy `ADMS_SIM_EXPECT_STATUS=403 node scripts/adms-simulator.mjs`. Lặp lại với serial đã thu hồi. So sánh status và media type để phân biệt WAF với handler. Thử từ một IP ngoài danh sách và kiểm tra request bị chặn tại edge.
- Trên DB pilot, dùng tài khoản vận hành tạm thu hồi `EXECUTE` của RPC và chạy với `ADMS_SIM_EXPECT_STATUS=503`. Cấp lại quyền đúng role, chạy lại tình huống và kiểm tra event chỉ xuất hiện sau commit. Dùng một dòng mẫu mới để phân biệt retry với event đã tồn tại trước đó.
- Trên registry pilot, đưa counter của phút hiện tại tới ngưỡng 120 để kiểm tra một request `ADMS_SIM_EXPECT_STATUS=429` có `Retry-After`. Kiểm tra riêng quota edge nếu đã cấu hình. Chờ sang phút sau và chạy lại upload để kiểm tra hồi phục.
- Đối chiếu push, retry/backlog, hai request đồng thời và ACK mất với receipt. Mạng IP-only cần một egress khác cho thiết bị thử thứ hai. Luồng token rotation có fixture local riêng.

## F. Kích hoạt và rollback sau phê duyệt

| Biến | Giá trị pilot |
| --- | --- |
| `ADMS_MODE` | `pilot` chỉ cho Preview đã duyệt. `local` cho loopback. Bỏ biến hoặc đặt `off` để tắt. |
| `ADMS_PILOT_HOST` | Hostname Preview riêng, không kèm scheme hoặc port. |
| `ADMS_PILOT_IPS` | Các IP nguồn chính xác, cách nhau bằng dấu phẩy. Kết nối trực tiếp đến Vercel. |
| `ADMS_SUPABASE_URL` | Origin HTTPS của Supabase thử nghiệm độc lập. Mode local dùng origin loopback. |
| `ADMS_SUPABASE_SERVER_KEY` | Server secret `sb_secret_…` hoặc key `service_role` cũ của đúng Supabase thử nghiệm. |
| `VERCEL`, `VERCEL_ENV`, `VERCEL_TARGET_ENV` | Biến hệ thống do Vercel cấp. Cần `VERCEL=1`, `VERCEL_ENV=preview`, và target ngoài production. |

1. Kiểm tra hostname Preview, dự án DB pilot và quyền vận hành. Với Supabase pilot đã có platform roles, áp dụng riêng migration ADMS trong một transaction, chẳng hạn `psql "$ADMS_PILOT_PG_URL" -X -1 -v ON_ERROR_STOP=1 -f supabase/migrations/20261209031148_adms_raw_ingestion.sql`. Kiểm tra RPC chỉ cấp cho `service_role`, schema private và schema cache PostgREST. Xác minh lịch sử riêng của dự án HR trước mọi kế hoạch phát hành sau pilot. [Quy trình đối chiếu lịch sử migration HR.](../supabase/README.md#migration-history-reconciliation)
2. Đăng ký thiết bị với `serial`, `name`, `customer_ref`, `site_ref`, `pilot_ip` và tùy chọn `model`, `firmware_version`. Registry tạo thiết bị ở trạng thái disabled. Để `echo_attlog_stamp` ở mặc định cho lần thử đầu. Kiểm tra egress dành riêng trước khi `enabled=true`.
3. Phát hành mã vào Preview và cấu hình WAF/Deployment Protection trên hostname pilot. Dùng biến `ADMS_*` server-side và các thiết lập Vite trỏ vào môi trường kiểm thử. Kiểm tra trạng thái tắt, sau đó bật `ADMS_MODE=pilot` ở Preview, xác minh IP/host và chạy checklist phần E. Giữ phạm vi pilot ở Preview khi chuyển giao.
4. Thu hồi một máy ngay tại registry bằng `UPDATE adms_private.devices SET enabled=false, revoked_at=now() WHERE serial='<serial>'`. Chặn toàn bộ pilot ngay tại WAF hoặc thu hồi `EXECUTE` của RPC ở DB pilot, sau đó bỏ `ADMS_MODE` và tạo lại Preview hoặc quay về bản Preview trước. Giữ các bảng raw và receipt để đối chiếu. Những thao tác này giới hạn ở ADMS và các tài nguyên pilot.

Vercel giới hạn payload function ở 4,5 MB. Handler dùng ngưỡng 64 KiB cho `ATTLOG`, 2 KiB cho command reply và từ chối body nén. Kiểm thử HTTP/1.1 local đã đi qua Node server. Mức batch thật, status trả từ edge và khả năng tương thích của firmware cần được quan sát ở Preview được duyệt. [Vercel Functions Limits.](https://vercel.com/docs/functions/limitations)

## G. Điểm còn mở

- Máy SenseFP M2/M2-LR và firmware cụ thể cần chứng minh custom hostname, TLS/SNI, ACK, chế độ upload chỉ attendance, retry/backlog và độc lập với phần mềm hãng.
- Xác thực mạnh ở tầng thiết bị cần tài liệu hoặc kiểm thử từ nhà cung cấp. Pilot hiện dựa vào HTTPS, IP dành riêng, registry và WAF. Mở rộng phạm vi chỉ sau khi xác minh đặc tính mạng và firmware.
- Kiểm tra trực tiếp `x-vercel-forwarded-for`, WAF, Deployment Protection và kích thước request trên hostname pilot đã duyệt. Các kết quả local dùng đường đi và fixture kiểm thử.
- Đối chiếu lịch sử migration và trạng thái trigger/approval trên production với các bản sửa trước. Dữ liệu ADMS của giai đoạn này chỉ có đích là DB local hoặc Preview được duyệt.
