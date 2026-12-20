import type { Pool } from "pg";
import { fetchB24Task } from "../../ork/b24-events/task-fetch";
import { assessB24AutoClaimEligibility } from "../../ork/b24-events/review-eligibility";

export async function buildOrkReviewCreateClaimMessengerDenial(pool: Pool, b24TaskId: number): Promise<string> {
  const task = await fetchB24Task(pool, b24TaskId);
  if (!task) {
    return "Не создано: не удалось прочитать задачу в Битрикс24. Повторите позже";
  }
  const eligibility = await assessB24AutoClaimEligibility(pool, {
    title: task.title,
    responsibleB24Id: task.responsibleId,
  });
  if (eligibility.eligible) {
    return "Не создано: не удалось создать рекламацию. Повторите позже";
  }
  switch (eligibility.reason) {
    case "no_pretension_marker":
      return "Не создано: в названии задачи нет метки претензии";
    case "no_responsible":
      return "Не создано: у задачи не указан исполнитель";
    case "executor_not_staff":
      return "Не создано: исполнитель не входит в список сотрудников ОРК. Добавьте его в настройках ОРК или создайте рекламацию вручную";
  }
}