# HR database and audit repairs

The active migrations now contain an HR-only catalog baseline followed by the
22 September 2026 access and workflow repairs. The original SQL files are
preserved byte-for-byte in `legacy_migrations/` for historical reference. That
old chain was not replayable: it referred to missing tables/functions and
contained incompatible recruitment schemas.

The baseline includes HR tables, constraints, indexes, functions, triggers,
views, grants and policies. It contains no employee/candidate records. Supabase
owns the `auth` and `storage` platform schemas; other applications in the shared
project remain outside this repository's baseline.

## Fresh environments

Run the active migrations in filename order against a new Supabase database.
The baseline, access repair, and attendance migration are required. The baseline reproduces the previous policy state;
the second migration closes the audited access gaps. Provision HR identities
through the normal administrative workflow after schema setup.

For the isolated regression suite, start a disposable PostgreSQL 17 container:

```sh
docker run --name hr-audit-postgres-20260922 --detach \
  --env POSTGRES_PASSWORD=hr-local-verification-only \
  --env POSTGRES_DB=hr_audit \
  --publish 127.0.0.1:55439:5432 postgres:17
npm run test:db
```

The runner is restricted to that local container. It creates a temporary database,
supplies minimal Auth/Storage platform contracts, replays the migrations, tests
an upgrade with existing rows, exercises HR roles with fixture data, and removes
only its own temporary database. It never reads `.env` or a linked project's
connection. This tests PostgreSQL behavior, not the hosted Storage HTTP service.

## Existing production project

**Do not execute the baseline on an existing database. Do not reset production.**
The baseline is a schema-history replacement, not an in-place upgrade.

The repair is prepared locally; this work has not changed production policies,
storage settings, migration history, records, or deployed Edge Functions.

Use a coordinated release:

1. Deploy the updated web client and distribute updated Electron bundles. Existing
   desktop releases embed the old public document URLs and do not auto-update.
   The new document code also works while the bucket is still public. Interview
   scheduling needs both the client change and the database migration.
2. Deploy `visit-summary`, `admin-reset-password`, and `admin-delete-user`, including
   their relative `_shared/hrAuth.js` import. Keep JWT verification enabled.
3. Confirm `interview_schedules` still has no legacy rows. The repair deliberately
   aborts if populated bigint interview references have not been mapped to UUID
   applications; it never guesses a mapping or deletes those rows.
4. Apply only `20260922065623_enforce_hr_access_and_repair_workflows.sql`, as one
   transaction. It scopes RLS, fixes the interview relationship and its views,
   protects approval/review fields, updates metrics and monthly summary triggers,
   recalculates existing attendance totals, and makes `employee-documents` private.
5. Verify a dedicated employee, scoped manager, and active administrator can use
   their intended workflows. Confirm anonymous and unrelated Auth accounts cannot
   read HR documents, summaries, candidate PII, or visit statistics. Confirm old
   public document links fail, and current downloads/short-lived previews succeed.

The Storage policy is restrictive for the HR document bucket, so bucket-agnostic
policies belonging to another application cannot grant HR access. Other buckets
retain their existing policy behavior. Previews expire after ten minutes;
downloads go through the authenticated Storage API. Existing issued signed URLs
remain valid until their expiration; existing CDN/browser caches may also persist.

## Migration history reconciliation

Before the next CLI `db push`, reconcile history explicitly against the verified
deployed schema. Archive the current migration-history rows first. Mark only the
superseded HR versions as reverted in metadata, then mark baseline version
`20260922065611` applied without executing it. Mark repair version `20260922065623`
applied only after its SQL has committed (or leave it pending for the CLI to apply).
Use `supabase migration repair <versions> --status reverted --linked` and
`supabase migration repair <version> --status applied --linked`; these commands
change history metadata, not schema or data. Check `supabase db push --dry-run`
before any subsequent push. Never clear another application's migration history.

The HR versions observed during the audit were `001`–`017`,
`20260726062417`, `20260726064032`, `20260726064139`, `20260726064351`,
`20260819072647`, `20260828072845`, `20260908071550`, `20260908075705`,
`20260908080558`, `20260908085246`, and `20260908085532`. Re-read remote history
before acting; several names/timestamps differed from the archived local files.

## Validation and remaining audit work

The repair suite passed 162 Node tests and 70 PostgreSQL assertions.
Coverage includes mapped and direct Auth identities, inactive/non-HR accounts,
approval bypass attempts, protected manager reviews, private document policies,
recruitment mutations/metrics, interview relationships, month boundaries in three
time zones, cross-month leave, migration rollback and existing-data backfill.
The updated Electron bundle also passed its offline native smoke checks,
including PDF worker startup and Blob export. An interactive browser check was
unavailable because no browser connection was available in this session. No
live sign-in or production write workflow was exercised.

Dependency upgrades and the broader source lint backlog are separate remaining
audit work. In particular, the existing jsPDF major upgrade needs PDF export
verification; `npm audit fix --force` proposes an incompatible ExcelJS downgrade.
The attendance follow-up now paginates time entries, leave and overtime sources,
including report/export reads. Other unrelated large queries still need their
own pagination review. No new application dependencies were introduced.

## Approved-leave attendance repair (26 September 2026)

`20260925093907_exclude_approved_leave_from_worked_days.sql` replaces the actual
public summary function. Its takeover audit and regression mapping are in
[`../Read/ATTENDANCE_TAKEOVER_AUDIT.md`](../Read/ATTENDANCE_TAKEOVER_AUDIT.md).

The production catalog remains INVOKER; the undeployed access-repair wrapper
retains its existing effective DEFINER boundary when consolidated. The migration
changes no table policy or existing function ACL. Backfill targets only months
with approved-request weekdays, captured before exact generated-row cleanup.

For this attendance release, apply that SQL alone in one transaction before
shipping the revised attendance client: approval cleanup now commits in the
database trigger. Do not execute the baseline on production or blindly push the
unreconciled migration directory. This is a release prerequisite, not a record
of deployment; this audit made no production writes.

The local database runner covers both the captured production catalog and the
repository access-repair chain, including privileges, targeted backfill, exact
cleanup near misses, OLD/NEW invalidation, accidental replay, and two-session
READ COMMITTED approval/fill races.

The follow-up closes the test/lint errors and stale-summary fallback: incomplete
attendance reads now return an error rather than old totals or fabricated zeros.
Leave edits compare the previously read employee/range/status/type/reason before
writing, and partial restoration offers an explicit retry of the released dates.
The temporary backfill table is dropped after use; separate-transaction and
same-transaction accidental replays both preserve rows and calculated values.
See the final follow-up section of the audit for verification results and limits.

## Triển khai bản sửa quyền chấm công và nghỉ phép tháng 12/2026

Production ở commit `c749d76` còn dùng hàm tổng hợp cũ và policy cho phép đọc ẩn danh. Hai migration dưới đây là bản nâng cấp theo từng bước cho catalog production đã kiểm tra. Mỗi file chạy trong một transaction riêng. Việc đối soát và sửa dữ liệu cũ được duyệt riêng.

### Chuẩn bị và triển khai

1. Kiểm tra lại commit, các hàm và ACL đích. Lưu bản sao schema, định nghĩa hàm, trigger, policy và trạng thái migration. Kiểm tra backup gần nhất, cửa sổ PITR nếu gói hiện tại hỗ trợ và khả năng khôi phục trên một database tách biệt. Dự án dùng chung với các ứng dụng khác, nên phương án phục hồi theo phạm vi HR cần được thử trước.
2. Sau khi được duyệt, áp dụng `20261208040028_restrict_time_tracking_summary_access.sql` bằng `psql -X -1 -v ON_ERROR_STOP=1 -f <file>`. Kiểm tra REST bằng anonymous, nhân viên, quản lý và HR Admin. Thử tạo một bản ghi pending trên môi trường kiểm thử hoặc bằng tài khoản và dữ liệu thử đã được phê duyệt. Xác nhận summary vẫn cập nhật qua RPC và trigger.
3. Lưu định nghĩa hậu bước 2 của `private.recompute_time_tracking_summary(text,integer,integer)` và `public.trigger_update_summary()` bằng `pg_get_functiondef`. Lưu trạng thái của `time_entries_skip_bulk_fill_on_leave` nếu trigger đã tồn tại. Áp dụng `20261208040151_repair_approved_leave_transactions.sql` trong transaction riêng. Hai file dùng `lock_timeout` 5 giây. DDL policy có thể chặn đọc/ghi ngắn lúc lấy khóa, và DDL trigger có thể chặn ghi. Chạy vào thời điểm ít tải. Nếu hết thời gian chờ khóa, kiểm tra transaction đã rollback rồi chọn lại thời điểm chạy.
4. Xác minh trigger nghỉ phép và overtime vẫn gắn đúng hàm, trigger chặn fill chạy trước INSERT và các trigger tổng hợp theo statement vẫn hoạt động. Dùng ca 30/11–01/12, nghỉ trùng ngày, thu hồi duyệt, bản ghi thủ công 09:00–17:00 và giờ premium. Kiểm tra REST từ quyền anonymous, chính mình, ngoài phạm vi quản lý, HR Admin, tài khoản bất hoạt và tài khoản thuộc customer boundary. Kiểm tra cả view cũ theo quyền nguồn và RPC theo employee ID. So sánh dashboard, báo cáo và export mới với dữ liệu nguồn.
5. Chỉ ghi nhận hai version cụ thể vào migration history sau khi kiểm tra SQL đã commit. Không dùng `db push` để tự động hòa giải lịch sử dự án dùng chung. Bản baseline, bản hardening tổng quát và bản sửa tháng 9 có phạm vi riêng, trong đó migration tháng 9 chứa backfill.
6. Sau khi người dùng duyệt mã nguồn, frontend có thể phát hành theo quy trình hiện tại. Thay đổi frontend bỏ lệnh xóa trực tiếp summary khi xóa nhân viên. FK `ON DELETE CASCADE` đã có trên production và đảm bảo xóa cùng transaction với hồ sơ nhân viên.

### Đối soát và sửa dữ liệu lịch sử

`maintenance/audit_approved_leave.sql` chỉ SELECT và trả số liệu gộp theo tháng. Nó kiểm tra các tháng có ngày nghỉ đã duyệt, tháng bắt đầu của các đơn đó và các summary còn ghi nhận ngày nghỉ. Khi không còn dữ liệu nguồn của một đơn hoặc báo cáo đã export, cần đối chiếu từ bản lưu được phép truy cập.

`maintenance/repair_approved_leave.sql` yêu cầu cả hai migration đã qua xác minh. Chọn danh sách ID và tháng bắt đầu/kết thúc cụ thể. ID dưới đây là ví dụ. Bản dry run kết thúc bằng `ROLLBACK`, hiển thị ID dòng tự động, kỳ tổng hợp, số liệu hiện tại và dự kiến. Giữ kết quả xác định từng nhân viên trong khu vực nội bộ đã được cấp quyền.

```sh
psql -X -v from_month=2025-10-01 -v through_month=2025-12-01 \
  -v employee_ids='["employee-id"]' -f supabase/maintenance/repair_approved_leave.sql
```

Chỉ sau khi người dùng duyệt dry run, chạy lại với đúng phạm vi và thêm `-v apply=true -v approved_plan=<digest>` cùng `-v backup_file=/duong-dan-noi-bo/backup.json`. Chọn đường dẫn mới trong thư mục an toàn và dùng `umask 077`. File lưu nguyên trạng những dòng sẽ bị xóa và những summary sẽ được tính lại. Script lấy khóa ghi ngắn trên bốn bảng chấm công liên quan, kiểm tra lại digest, ghi backup rồi mới chạy DML. Nếu đường dẫn backup, số dòng xóa hoặc tổng hợp sau sửa không khớp, transaction dừng. Lặp lại sau khi sửa xong trả về không có thay đổi. Chạy lại truy vấn audit theo kế hoạch và đối chiếu báo cáo mới. Báo cáo hoặc đánh giá đã duyệt, lưu hoặc export được xử lý theo quy trình lưu trữ hiện hành.

### Hoàn tác

- **Nghiệp vụ.** Dùng định nghĩa đã lưu sau bước bảo mật để phục hồi `private.recompute_time_tracking_summary` và `public.trigger_update_summary` trong một transaction. Khôi phục trigger chặn fill theo trạng thái trước bước 3. Với catalog kiểm tra được, bỏ riêng trigger và hàm chặn mới. Sau khi khôi phục hàm tính, có thể bỏ hàm thuần đọc `private.calculate_time_tracking_summary` nếu không còn phụ thuộc. Xác minh lại anonymous vẫn bị từ chối và HR vẫn đọc được theo phạm vi. Với các tổng hợp sinh ra trong thời gian bản sửa hoạt động, đối soát các kỳ liên quan trước khi quyết định refresh.
- **Quyền truy cập.** Nếu cần điều chỉnh để duy trì luồng HR, dùng migration bù với quyền đọc theo phạm vi và hàm tính lại đã kiểm tra người gọi. Giữ các lệnh thu hồi quyền `PUBLIC`/`anon`, các policy giới hạn HR và customer boundary. Backup catalog dùng để so sánh, không phục hồi policy đọc công khai từ bản cũ.
- **Sửa lịch sử.** Nếu lỗi phát sinh trước khi commit, transaction tự rollback. Sau commit, dùng file JSON và backup đã kiểm tra để chuẩn bị bản hoàn tác giới hạn đúng ID và tháng được duyệt. So sánh hiện trạng với kết quả sau sửa, kiểm tra xung đột theo `(employee_id, date, clock_in)` và loại khỏi batch các dòng hoặc kỳ đã có nghiệp vụ mới. Khôi phục chọn lọc trong một transaction và đối soát lại. Nếu cần khôi phục dòng tự động vẫn nằm trên ngày đã duyệt, thử quy trình trên bản khôi phục tách biệt trước vì trigger sẽ chặn dòng đó. Không ghi đè bản ghi thủ công hay dùng restore toàn dự án để xử lý một batch HR.

### Kiểm thử local

Runner `scripts/test-hr-database.mjs` kiểm tra cả chuỗi migration mới và bản sao catalog production. Nhánh kiểm thử forward dùng Docker image `postgrest/postgrest:v14.16`, cổng loopback, JWT tạo riêng cho fixture và dữ liệu giả. Runner cũng kiểm tra dry run, digest sai, backup lỗi, apply, chạy lại và rollback nghiệp vụ. Các database, role và container REST thử nghiệm được dọn sau khi chạy.
