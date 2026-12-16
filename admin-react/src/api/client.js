import axios from "axios";

const client = axios.create({
  baseURL: "/api/admin-react",
});

client.interceptors.request.use((config) => {
  const token = localStorage.getItem("admin_token") || import.meta.env.VITE_ADMIN_TOKEN || "";
  if (token) {
    config.headers["x-admin-token"] = token;
  } else if (config.headers) {
    delete config.headers["x-admin-token"];
  }
  return config;
});

client.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401) {
      localStorage.removeItem("admin_token");
      window.location.href = "/admin-new/login";
    }
    return Promise.reject(err);
  }
);

export default client;
