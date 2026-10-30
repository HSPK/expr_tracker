import {createRoot} from "react-dom/client";
import {Session} from "./session";
import {ThemeProvider} from "./theme";
import "uplot/dist/uPlot.min.css";
import "./styles.css";

createRoot(document.getElementById("app")!).render(<ThemeProvider><Session /></ThemeProvider>);
