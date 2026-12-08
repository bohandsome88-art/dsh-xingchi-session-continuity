# Tiếp tục phiên Xingchi

Bundle này hoạt động với provider `custom-xingchi`. Khi lịch sử đạt 80 mục phản hồi, nó thay phần đầu lịch sử bằng checkpoint DSH an toàn và dùng mã affinity mới ở các request gửi Xingchi. Mỗi khối văn bản, reasoning và lời gọi công cụ được đếm riêng; plugin giữ khoảng 18 mục gần nhất và giới hạn đầu ra tóm tắt ở 20.480 token. Các cặp gọi công cụ/kết quả không bị tách; log sự kiện gốc vẫn được lưu trong session. Compaction hiện có trong preset Agent vẫn hoạt động cho provider khác và các hành vi còn lại.

## Cài từ source

Clone repository này, rồi dùng Plugin Manager của DSH để cài bundle từ đường dẫn tuyệt đối tới thư mục vừa clone. Bundle dùng các thư viện đã có trong DSH; không cần chạy `npm install` trong thư mục source. Cài đặt local liên kết tới thư mục đó, vì vậy giữ nguyên thư mục cho tới khi gỡ bundle.

## Bật, tắt và gỡ

Bundle có thể bật/tắt trong Plugin Manager. Khi tắt hoặc gỡ bundle, patch hoàn nguyên về đúng composition trước khi cài; các listener và header rewrite của plugin được tháo. Không sửa file profile hay mã nguồn DSH.

Checkpoint đã được ghi vào chat vẫn còn sau khi tắt/gỡ. Log gốc vẫn nằm trong lịch sử sự kiện, còn phần bề mặt dùng cho các lượt tiếp theo giữ dạng checkpoint.

## Giới hạn

Plugin chỉ thay đổi route `custom-xingchi`. Lỗi `session_turn_limit_exceeded` được retry tối đa một lần sau khi checkpoint được tạo và flush thành công; lỗi 400 khác, hủy lượt hoặc checkpoint tóm tắt không hoàn chỉnh không được retry. Nếu flush lỗi sau khi DSH đã commit checkpoint trong bộ nhớ, plugin giữ trạng thái native và log gốc, không retry; checkpoint đó có thể chưa được lưu đầy đủ xuống đĩa. Gateway Xingchi vẫn có thể áp giới hạn cấp tài khoản hoặc quy tắc affinity khác. Trần tóm tắt 20.480 token phù hợp giới hạn đầu ra khai báo trong cấu hình model; chưa được thử bằng request Xingchi thật.

Bản này được kiểm tra trên DSH 0.2.2-rc.1 và Node.js 24.22.1, nạp các thư viện có sẵn từ CLI DSH. Cài đặt local liên kết trực tiếp tới thư mục bundle này; giữ thư mục cho tới khi gỡ bundle. Tắt/gỡ bundle trong Plugin Manager để trở về cấu hình DSH ban đầu.

Chạy `node --check index.js && node --check check.mjs && node check.mjs` từ thư mục repository. Bài kiểm tra hiện dùng DSH đã cài tại `/opt/dsh`, Cordis và Session thật với bộ giả lập LLM; khả năng gateway Xingchi thật chấp nhận phiên mới và hình ảnh hiển thị trong Plugin Manager chưa được xác minh.
