/**
 * 部署后运行时配置。
 *
 * 留空：使用当前站点的同源 /api/（推荐 Nginx 同域反代）。
 * 独立 API：改成 https://api.example.com，保存后刷新页面即可，无需重新构建。
 * 注意：公网 HTTPS 页面不能指向 http://localhost:3000，否则会被浏览器拦截。
 */
window.__RELATION_CONFIG__ = {
  apiBaseUrl: '',
}
