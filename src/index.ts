import "dotenv/config";
import { createApp } from "./routes/index.js";

const port = Number(process.env.PORT ?? 3000);
const app = createApp();

app.listen(port, () => {
  console.log(`Twiggy Genie listening on port ${port}`);
});
