# Tiếp tục phiên Xingchi

**Package: `@bohandsome88-art/xingchi-session-continuity` · Phiên bản: 1.0.5**

[English](https://github.com/bohandsome88-art/dsh-xingchi-session-continuity/blob/main/README.md) | **Tiếng Việt** | [简体中文](https://github.com/bohandsome88-art/dsh-xingchi-session-continuity/blob/main/README.zh-CN.md)

Bundle bổ sung checkpoint tự động cho provider `custom-xingchi` ngay trong cuộc trò chuyện DSH hiện tại. Trước mỗi bước, nếu lịch sử đang hiển thị có ít nhất **88 mục đầu ra assistant**, plugin chọn một đoạn đầu an toàn để tóm tắt và giữ khoảng **22 mục gần nhất**. Mỗi khối text không rỗng, reasoning và lời gọi công cụ được đếm riêng; mỗi assistant message được tính ít nhất một mục. Đây là phép đếm cục bộ thận trọng, chưa phải phép đo bộ đếm thật của gateway.

Plugin giữ system prompt đầu lịch sử và không cắt ngang cặp gọi công cụ/kết quả. Ranh giới an toàn có thể khiến phần giữ lại lớn hơn 22 mục; nếu không có đoạn đầu phù hợp thì không tạo checkpoint. Agent, Session, công việc đang chạy và quyền sở hữu Agent Teams vẫn ở cuộc trò chuyện hiện tại. Log sự kiện gốc được giữ nguyên; checkpoint thay phần tương ứng trên bề mặt dùng cho request tiếp theo.

## Cách tóm tắt và đổi phiên request

Plugin gọi trực tiếp `BasicCompactionEngine.summarize(input, agent, signal)` của DSH với đúng input replay, Agent thật và Session gốc. DSH gửi lại system prompt, các message theo vai trò ban đầu, tool schemas và `session.toolHistory()`, rồi thêm chỉ dẫn compaction native. Lịch sử không được ép thành JSON trong một user message.

Mỗi lần gọi tóm tắt có một `randomUUID()` mới làm `sessionId` của request LLM. Với route Xingchi/Responses đang kiểm tra, UUID này đi vào `prompt_cache_key` và bốn header `x-session-affinity`, `x-session-id`, `x-opencode-session`, `x-opencode-session-id`; `x-client-request-id` được giữ nguyên. Các request hội thoại thông thường dùng affinity ổn định suy ra từ Session id và `surface.replaceGeneration`, nên checkpoint đã commit làm đổi affinity và khôi phục Session vẫn giữ được giá trị đó.

Giới hạn đầu ra tóm tắt được chuẩn hóa thành **65536 token** ở cả cấu hình chung và từng model policy, không sửa object cấu hình của bên gọi. Đây là trần được yêu cầu; pi-ai có thể giảm ngân sách theo dung lượng context còn lại, và gateway vẫn có thể từ chối. Chỉ đầu ra có finish rõ ràng là `stop` được chấp nhận. Reasoning được phép đi cùng text hợp lệ: native `rawOutput` giữ cả hai, nhưng checkpoint chỉ lưu phần text. `max-tokens`, `tool-calls`, thiếu finish, lỗi stream, hoặc tóm tắt không đủ điều kiện native đều không được commit thành checkpoint.

## Tương thích và hủy thao tác

Bản **1.0.4** không khai báo `engines.dsh` hay peer dependency DSH, nên Plugin Manager không chặn cài đặt theo số phiên bản DSH. Các bản đã xác minh là CLI Harness chính thức **0.2.2-rc.1**, **0.2.2-rc.4** và bản dsh-go rc.1 hiện có; không cần dsh-go trên Harness chính thức. Các bộ kiểm tra chạy bằng Node.js **24.22.1**; rc.4 yêu cầu Node.js **>=24.9.0**. Plugin nạp BasicCompactionEngine từ CLI entry thật, rồi nạp các package phụ thuộc từ Basic, nên không cần các dependency gián tiếp được hoist lên CLI. CLI đã build/đóng gói là đường chạy được xác minh; launcher source chưa build và host nhúng khác chưa được kiểm tra.

Harness chính thức không có `dshGoRecall`, nên plugin bỏ qua phần mở rộng đó. Trên dsh-go, nếu export này có mặt thì phải là extension v1 đầy đủ; plugin giữ nguyên các guard và Session gốc dùng để kiểm tra. Export có mặt nhưng lỗi, thiếu phương thức hoặc sai phiên bản sẽ làm plugin từ chối kích hoạt.

**Điểm phụ thuộc nội bộ:** sửa lỗi hủy ngay sau khi tóm tắt hoàn tất dùng `regionDependencies()` chưa được tài liệu hóa của `@deepseek-ai/dsh-compaction-basic` **0.2.2-rc.1 và 0.2.2-rc.4**. Mỗi lần `compactRegion` có receiver riêng và bọc token meter để kiểm tra signal ngay sau phép đo stability native, trước commit đồng bộ. Cách này chặn thay bề mặt khi lượt bị hủy hoặc plugin bị unload ở khoảng sau khi summary resolve. Phải kiểm tra lại luồng này khi nâng DSH; các bản chưa kiểm tra không bị chặn chỉ vì số phiên bản, nhưng vẫn cần giữ API và thứ tự commit tương thích.

Signal của bên gọi được kết hợp với signal vòng đời plugin. Manual `compactNow` chuyển signal kết hợp vào luồng maintenance native và giữ `sourceCommandId`; hủy trước commit có thể ghi cặp sự kiện compaction thất bại nhưng giữ nguyên bề mặt. Lớp fetch chỉ áp dụng trong scope tóm tắt, kiểm tra recall/cancellation lại ngay trước khi gửi và từ chối redirect; các lỗi guard gốc được giữ lại. Hủy hoặc lỗi lưu trữ xảy ra sau commit không hoàn tác checkpoint đã commit.

## Cài bằng GitHub hoặc Plugin market

Bundle này dành cho Host Cordis. Các bước dưới đây áp dụng cho **Harness Web → Plugins** trên CLI chính thức hoặc dsh-go; các bản đã kiểm tra được liệt kê ở phần tương thích. Không cần cài dsh-go khi dùng Harness chính thức. Trình cài plugin native của dsh-go chưa được xác minh.

### Tên package và chuyển từ bản cũ

Từ bản **1.0.5**, tên package là **`@bohandsome88-art/xingchi-session-continuity`**, dùng username GitHub của tác giả làm scope. Vẫn cài qua GitHub hoặc đường dẫn local, không cần phát hành lên npm. Implementation compaction giữ nguyên từ 1.0.4.

Nếu đang cài bản trước **1.0.5**, gỡ bundle cũ qua **Plugins** trước khi cài tên mới. Đây là thay đổi định danh package, nên cài 1.0.5 không tự thay dependency cũ. Hai bản dùng chung Loader row id; chỉ giữ một bundle được cài. Checkpoint đã commit vẫn nằm trong Session. Override chỉ theo id vẫn áp dụng; override kèm tên package cũ cần cập nhật, và override `disabled: true` được giữ lại có thể khiến row mới vẫn tắt.

### GitHub trực tiếp

Mở **Plugins → Install plugin**, nhập đúng spec GitHub có tiền tố:

```text
github:bohandsome88-art/dsh-xingchi-session-continuity
```

Để khóa đúng bản **1.0.5** với tên package mới, nhập `github:bohandsome88-art/dsh-xingchi-session-continuity#v1.0.5`. Có thể dùng URL đầy đủ `https://github.com/bohandsome88-art/dsh-xingchi-session-continuity`, hoặc khóa một commit bằng `#<commit>`. Chuỗi trần `bohandsome88-art/dsh-xingchi-session-continuity` không phải spec hợp lệ của Plugin Manager. Cách này cài trực tiếp từ GitHub, không cần npm.

### Plugin market (Discover)

Nếu profile chưa có **Discover**, bật bundle tùy chọn `@deepseek-ai/dsh-experimental-plugin-market-bundle`. Trong **Plugins → Discover → Add index source**, thêm URL index:

```text
https://raw.githubusercontent.com/bohandsome88-art/dsh-xingchi-session-continuity/main/market/index.json
```

Chọn **Tiếp tục phiên Xingchi → Install** cho **`@bohandsome88-art/xingchi-session-continuity`**. Mục cũ riêng biệt giữ các bản 1.0.2–1.0.4; từ 1.0.5 trở đi, chọn mục có đúng tên package ở trên. Index market dùng Git source khóa commit và vẫn cài qua Plugin Manager; không phải một danh sách market công khai tự động của DSH.

### Cài local

Dùng Plugin Manager của DSH để cài bundle từ đường dẫn tuyệt đối tới thư mục source. Không cần chạy `npm install`; bundle dùng package đã có trong DSH và không khai báo install script. Cài local liên kết tới thư mục này, vì vậy giữ nguyên thư mục cho tới khi gỡ bundle.

Bundle thêm một Host row riêng với `isolate.compaction: true`, giữ `auto` kế thừa ở trạng thái tắt để không đăng ký trùng dịch vụ đã có. Các row compaction ở root/Agent preset và lệnh `/compact` vẫn dùng engine native; cấu hình 65536 token và UUID mới của plugin áp dụng cho các lần tóm tắt do engine Xingchi thực hiện, không thay cấu hình các engine native đó. Có thể bật/tắt hoặc gỡ trong Plugin Manager; khi tháo, listener/header rewrite của bundle được gỡ và pending summary bị hủy.

Wrapper fetch không được bảo đảm phối hợp với mọi wrapper khác: wrapper bất đồng bộ đã giữ dispatcher cũ có thể tiếp tục gửi sau khi guard cuối đã chạy nếu trạng thái recall đổi trong lúc nó chờ; unload không theo thứ tự có thể để lại hoặc khôi phục một dispatcher đã inactive. Bundle không sửa trực tiếp source DSH hay file profile.

## Retry, lưu trữ và giới hạn xác minh

Lỗi có code chính xác `session_turn_limit_exceeded` được phục hồi tối đa một lần cho mỗi turn/step. Plugin chỉ yêu cầu retry sau khi có checkpoint mới, flush trả về đúng `true` và lượt chưa bị hủy. Lỗi 400 khác, lỗi tóm tắt, hủy và flush thất bại không cho phép retry phục hồi. Khi checkpoint tự động trước bước thất bại, plugin ghi cảnh báo rồi để lượt thử request bình thường nếu signal của lượt chưa bị hủy.

Transaction native commit trước lần flush do plugin yêu cầu. Nếu flush ném lỗi hoặc trả về `false`, checkpoint có thể đã thay bề mặt trong bộ nhớ nhưng chưa được lưu đầy đủ xuống đĩa; plugin không tự rollback và không yêu cầu retry lỗi giới hạn trong trường hợp đó.

Từ thư mục source, đặt `DSH_TEST_ENTRY` trỏ tới **CLI `lib/bin.js` thật của bản DSH cần kiểm tra**:

```sh
export DSH_TEST_ENTRY=/duong-dan/toi/@deepseek-ai/dsh/lib/bin.js
node --check index.js && node --check check.mjs && node --check wire-check.mjs
node compat-check.mjs
node check.mjs
node wire-check.mjs
```

[compat-check.mjs](./compat-check.mjs) kiểm tra cách nạp peer không hoist và sáu trạng thái export recall. [check.mjs](./check.mjs) dùng Cordis và Session thật với LLM, token meter và flush giả lập. [wire-check.mjs](./wire-check.mjs) mặc định kiểm tra implementation thật với Agent/Session, dịch vụ DSH, pi-ai và OpenAI SDK đã cài; credentials và phản hồi HTTP được giả lập, redirect dùng server loopback. Chế độ `--independent` chỉ dành cho bridge thử nghiệm dsh-go, không thay thế kết quả của implementation thật và không phải kiểm tra tương thích Harness chính thức. Cần cả ba check thành công trên source cuối cùng trước khi kết luận các regression cục bộ đã qua.

Bản **1.0.4** giữ nguyên implementation của 1.0.3 và bỏ giới hạn phiên bản DSH trong metadata. Các check strict package layout, hành vi và production wire đã chạy lại thành công trên rc.4 chính thức; hành vi và recall wire cũng qua trên bản mobile hiện có. Cài local, trạng thái `active` và tắt/bật qua Plugin Manager rc.4 đều qua, giữ nguyên engine native. Bộ đánh giá tương thích thật chấp nhận manifest mới với cả số phiên bản prerelease và tương lai giả lập; đây chỉ là kiểm tra metadata, không phải thử runtime alpha hay bảo đảm mọi phiên bản DSH đều chạy được.

Cài từ tag GitHub `v1.0.4` và qua Discover với index công khai đều đã qua trên hai profile rc.4 sạch riêng biệt: version, hash implementation, metadata/icon, trạng thái `active`, tắt/bật và gỡ bundle; Agent cùng engine native được giữ nguyên. Discover chọn **1.0.4**, khóa commit `498877558105dc24c19b79ad0b3e08ef68780a4d` và không khai báo giới hạn phiên bản DSH. Parser Discover chính thức xác nhận index hợp lệ; các mục lịch sử không thay đổi. Kiểm tra tag/ref và hash các tài nguyên công khai cũng qua. Những kiểm tra này dùng profile tạm, tách biệt profile đang sử dụng.

Bản **1.0.3** đã qua các bộ kiểm tra hành vi và production wire trên CLI chính thức **0.2.2-rc.1**, **0.2.2-rc.4** và bản dsh-go rc.1 hiện có. Trên Harness chính thức, tóm tắt và commit native chạy khi không có extension dsh-go; trên bản mobile, các kiểm tra recall vẫn chạy. Kiểm tra strict package layout và rà soát độc lập cũng đã qua. Cài local qua Plugin Manager trên profile rc.4 sạch trả về `application: applied`, row `active`, metadata Anh/Việt và icon. Tắt/bật đều áp dụng thành công, hủy lifetime cũ, tạo lại instance Xingchi và giữ nguyên engine native trong preset `standard`. Cài từ tag GitHub `v1.0.3` và qua Discover với custom index công khai cũng đã qua trên hai profile rc.4 sạch riêng biệt. Cả hai kiểm tra xác nhận version, hash implementation, metadata, trạng thái `active`, bật/tắt và gỡ bundle thành công; Agent cùng engine native vẫn được giữ nguyên. Discover chọn đúng bản tương thích và khóa commit `65384466dab7c09311b8683ef1d764f7cd60cc0c`. Các kiểm tra cài đặt dùng profile tạm, tách biệt profile đang sử dụng; dữ liệu inventory không xác minh cách giao diện render.

Các check dùng LLM/HTTP giả lập không chứng minh gateway Xingchi thật chấp nhận phiên mới, ngân sách 65536 token, giới hạn 100 mục với native replay hoặc một lô nhiều tool call. Replay tóm tắt vẫn chứa assistant/tool turns; đổi UUID không làm request đó ngắn hơn. Khả năng lưu xuống đĩa thật và tương tác với wrapper fetch khác vẫn chưa được xác minh đầu cuối.
