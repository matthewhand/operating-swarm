import { afterEach, describe, expect, it } from 'vitest'
import { clearManagedQuestions, observeManagedQuestion, replayManagedQuestions } from '../managedQuestions'
import { peekAvatarQuestion } from '../animatedAvatar/attention'
import type { ChatWsEvent } from '../chatWs'
const q=(id:string,turnId:string):ChatWsEvent=>({kind:'user_question',agentId:'api_agent',
  question:{id,turnId,managed:true,ask:'Which?',choices:['a','b'],other:'Other'}})
const done=(id:string,turnId:string):ChatWsEvent=>({kind:'question_settled',id,turnId,
  agentId:'api_agent',state:'cancelled',resume:true})
afterEach(clearManagedQuestions)
describe('managed question attention',()=>{
  it('keeps one real agent badge until both exact pending questions settle',()=>{
    observeManagedQuestion(q('one','turn1'),'chat1')
    observeManagedQuestion(q('two','turn2'),'chat2')
    expect(peekAvatarQuestion('api_agent')).toBe(true)
    observeManagedQuestion(done('one','turn1'),'chat2')
    const reopened:ChatWsEvent[]=[]
    replayManagedQuestions('chat1',event=>reopened.push(event))
    expect(reopened).toEqual([q('one','turn1')])
    observeManagedQuestion(done('one','turn1'),'chat1')
    expect(peekAvatarQuestion('api_agent')).toBe(true)
    observeManagedQuestion(done('one','turn1'),'chat1')
    observeManagedQuestion({kind:'turn_finished',turnId:'turn2',agentId:'api_agent'},'chat2')
    expect(peekAvatarQuestion('api_agent')).toBe(false)
  })
})
