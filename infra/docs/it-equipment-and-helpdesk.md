---
title: IT Equipment and Helpdesk
acl_roles: [intern, employee, hr, admin]
---

# IT Equipment and Helpdesk

How to get equipment, how to get help, and what to do when something is lost or broken.

## Equipment you receive

| Role        | Laptop                       | Other equipment                            |
| ----------- | ---------------------------- | ------------------------------------------ |
| Engineer    | 16 GB RAM, 512 GB SSD laptop | Monitor, keyboard and mouse on request     |
| Designer    | 32 GB RAM laptop             | External monitor, drawing tablet           |
| Other staff | 8 GB RAM, 256 GB SSD laptop  | Mouse and headset                          |
| Intern      | Shared pool laptop           | Returned on the last day of the internship |

Laptops are replaced every 3 years, or earlier if they are broken beyond repair. Your equipment
is recorded against your name in the asset register.

## Helpdesk

The IT helpdesk helps with laptops, accounts, VPN, email and software.

- Email: helpdesk@acme.example
- Slack: #it-helpdesk
- Phone: extension 100 (office hours, 09:00 to 18:00, Monday to Friday)
- Urgent problems outside office hours: call 0300-0000-100

## Raising a ticket

1. Send an email to helpdesk@acme.example, or use the form pinned in #it-helpdesk.
2. Say what is wrong, since when, and attach a screenshot if you can.
3. You will get a ticket number such as `IT-1042` by reply.
4. Priority 1 problems (you cannot work at all) are answered within 1 hour. Priority 2 within 1
   working day. Priority 3 (requests, questions) within 3 working days.

## VPN

Use the company VPN whenever you are not in the office. To check that it is connected, run this in a terminal:

```bash
# should print an address that starts with 10.20.
ip addr show acme-vpn
```

If the VPN does not connect, restart the client and try again. If it still fails, raise a ticket
and include the output of this command:

```bash
acme-vpn --status --verbose
```

## Passwords and accounts

- Passwords must have at least 12 characters and are changed every 90 days.
- Multi-factor authentication is required for email and the HR portal.
- To reset a password yourself, go to account.acme.example/reset. If you are locked out, call the helpdesk.

## Software

Install only software from the Acme Software Portal. If you need something that is not there, raise
a ticket with the name of the software and the business reason. Licensed software is approved by
your manager and by IT.

## Lost, stolen or broken equipment

1. Report a lost or stolen laptop to the helpdesk within 1 hour and to your manager the same day.
2. IT will lock the device remotely.
3. For theft, file a police report (FIR) and send a copy to IT.
4. Broken equipment is repaired or replaced. If damage is caused by carelessness more than once,
   HR may ask you to share the cost.

## Returning equipment

When you leave Acme, return all equipment on your last working day. The final salary is released
after IT confirms the return.
