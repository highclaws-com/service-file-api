# HighClaws File API

A REST API for file management backed by WebDAV storage.

## Features

- List files and directories with pagination and sorting
- Read and write file content
- Create, rename, move, copy, and delete files/folders
- HLS video streaming support
- WOPI integration for document editing
- File upload via multipart form data

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `8971` | Server port |
| `WEBDAV_URL` | Yes | - | WebDAV server URL |
| `WEBDAV_TOKEN` | Yes | - | WebDAV authentication token |
| `ROOT` | No | - | Root directory path |
| `PAGE_LIMIT` | No | `20` | Items per page |
| `MAX_UPLOAD_MB` | No | `50` | Max upload size in MB |
| `WOPI_TOKEN` | No | - | WOPI authentication token |


## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/healthz` | Health check |
| `GET` | `/api/files` | List files in directory |
| `GET` | `/api/locate` | Find file by path |
| `GET` | `/api/file/content` | Download file |
| `PUT` | `/api/file/content` | Upload/save file |
| `POST` | `/api/folders` | Create folder |
| `POST` | `/api/file/rename` | Rename file |
| `POST` | `/api/file/move` | Move file |
| `POST` | `/api/file/copy` | Copy file |
| `DELETE` | `/api/file` | Delete file |
