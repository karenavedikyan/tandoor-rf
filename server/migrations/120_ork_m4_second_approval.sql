-- Списание (M4): второй ответ только когда сумма от порога из настроек «Согласования».
UPDATE ork_approval_second_flags SET on_threshold = TRUE WHERE action_code = 'M4';
