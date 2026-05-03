import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
// Side-effect import: initializes the i18next singleton + registers the
// react-i18next bindings before any component calls useTranslation().
import "./i18n.js";

createRoot(document.getElementById("root")!).render(<App />);
