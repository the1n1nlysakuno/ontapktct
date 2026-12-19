# Web Ôn Đa Năng (v3)

Ứng dụng web ôn tập trắc nghiệm đa môn (HTML/CSS/JS thuần, không cần build) tích hợp Firebase Authentication & Cloud Firestore để đồng bộ đa thiết bị.

## Cấu trúc thư mục

```text
web-on-da-nang/
├── index.html       # Giao diện HTML chính
├── styles.css       # Giao diện Sáng/Tối & Responsive (dùng font hệ thống tải tức thì)
├── js/
│   ├── firebase.js  # Khởi tạo Firebase, Auth & gom lượt ghi Firestore (debounce)
│   ├── storage.js   # Lưu trữ localStorage, nhớ tab đang mở & giao diện Sáng/Tối
│   ├── utils.js     # Chuẩn hóa chương, lọc đáp án, trích xuất JSON
│   └── app.js       # Logic 3 trang SPA, luyện tập lưu theo chương & trộn đề
└── README.md
```

## Điểm mới ở bản v3
1. **Sửa lỗi lệch số câu đã làm:** Không tính các câu bỏ trống khi nộp bài kiểm tra vào tổng câu đã làm; tự động dọn dữ liệu cũ bị tính nhầm (`lastAnswer === -1`); đồng bộ đặt lại tiến độ của chương khi bấm **Làm lại từ đầu** / **↺ Làm lại chương này** để số liệu ở Trang chủ luôn khớp 100% với bảng danh sách câu hỏi.

## Các tính năng từ bản v2
1. **Lưu riêng tiến độ Luyện tập từng chương (đồng bộ cả Cloud):** Khi thoát ra hoặc tải lại trang, vị trí câu đang dừng, đáp án đã chọn và cờ phân vân của chương đó vẫn được giữ nguyên. Khi bấm lại vào chương, hệ thống hiện thông báo hỏi **"Tiếp tục (Câu X)"** hoặc **"Làm lại từ đầu"**.
2. **Tách bạch chế độ Thi / Kiểm tra:** Bài kiểm tra chương và đề tự trộn không lưu phiên làm dở khi thoát hoặc F5, chỉ ghi nhận điểm và lịch sử khi bấm **Nộp bài**.
3. **Gom lượt ghi Firestore (Debounce 2.5s + tự đẩy khi rời tab):** Giảm độ trễ và tiết kiệm hạn mức ghi Firebase.
4. **Font hệ thống & Dark Mode:** Mở trang tức thì, có nút chuyển giao diện Sáng/Tối trên thanh điều hướng.

## Cách chạy thử trên máy (Local)
Do sử dụng ES Modules (`type="module"`), hãy mở thư mục bằng **VS Code Live Server** hoặc chạy lệnh:
```bash
npx serve .
```
