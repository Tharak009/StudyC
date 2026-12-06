import type { Request, Response } from "express";
import { streamAcademicModerationService, type StreamAcademicModerationService } from "../services/stream-academic-moderation.service.js";

export class StreamWebhookController {
  constructor(private readonly service: StreamAcademicModerationService = streamAcademicModerationService) {}

  async beforeMessageSend(request: Request, response: Response): Promise<void> {
    const signature = request.get("x-signature");
    const rawBody = (request as Request & { streamRawBody?: Buffer }).streamRawBody;
    const result = await this.service.handle(rawBody, signature);
    response.status(result.status);
    if (result.body) response.json(result.body);
    else response.end();
  }
}

export const streamWebhookController = new StreamWebhookController();
